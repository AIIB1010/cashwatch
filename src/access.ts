import { timingSafeEqual, X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import { isIP } from 'node:net';
import { createSecureContext } from 'node:tls';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { AppContext } from './app.ts';
import type { Config } from './config.ts';
import type { Sessions } from './session.ts';
import { Throttle } from './throttle.ts';

const hostOf = (raw: string | undefined): string | null => {
  if (!raw || /[\s/\\@?#]/.test(raw)) return null;
  try { return new URL(`http://${raw}`).hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase(); } catch { return null; }
};
export const isLoopbackHost = (h: string): boolean => h === 'localhost' || h === '::1' || (isIP(h) === 4 && h.startsWith('127.'));

/**
 * הגנה מ-DNS rebinding: אתר זדוני יכול להפנות שם שבשליטתו ל-127.0.0.1 ולהיראות לדפדפן כאותו מקור, אבל כותרת Host
 * עדיין מכילה את השם שלו. כתובת IP מותרת תמיד (אין שם להפנות); שם מותר רק אם הוא הוגדר.
 */
export function hostAllowed(header: string | undefined, d: Config['dashboard']): boolean {
  const h = hostOf(header);
  if (!h) return false;
  if (h === 'localhost' || isIP(h)) return true;
  let pub: string | null = null;
  try { pub = d.publicUrl ? new URL(d.publicUrl).hostname.toLowerCase() : null; } catch { /* כתובת לא תקינה לא מתירה כלום */ }
  return h === pub || h === hostOf(d.host) || d.allowedHosts.some((x) => x.toLowerCase() === h);
}

const isApi = (req: Request) => req.path === '/api' || req.path.startsWith('/api/');
const deny = (req: Request, res: Response, code: number, error: string) => (isApi(req) ? res.status(code).json({ error }) : res.status(code).type('text/plain').send(error));

export function hostGuard(ctx: AppContext): RequestHandler {
  return (req, res, next) => {
    if (hostAllowed(req.headers.host, ctx.config.dashboard)) return next();
    deny(req, res, 421, 'הכתובת הזו לא מורשית לגשת ל-CashWatch. פתח את CashWatch מהאייקון שליד השעון, או הוסף את שם המחשב בהגדרות ← "API ואינטגרציות" ← "שמות מורשים".');
  };
}

/** דף של אתר אחר (גם מפורט אחר במחשב) לא ניגש ל-API. בקשות בלי הכותרות האלה – המגש, סקריפטים – ממשיכות כרגיל */
export function sameOriginGuard(req: Request, res: Response, next: NextFunction): void {
  const site = req.headers['sec-fetch-site'];
  const origin = req.headers.origin;
  let ok = site === undefined || site === 'same-origin' || site === 'none';
  if (ok && origin !== undefined) { try { ok = new URL(origin).host === req.headers.host?.toLowerCase(); } catch { ok = false; } }
  if (ok) return next();
  res.status(403).json({ error: 'בקשה מאתר אחר נחסמה' });
}

/** המגש מזהה לפי הכותרת הזו חלון שמחכה לכניסה */
const LOGIN_TITLE = 'כניסה ל-CashWatch';
// הדף מתרענן לבד, כך שחלון שנשאר פתוח ממשיך ברגע שנכנסים דרך האייקון
const LOGIN_PAGE = `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><meta http-equiv="refresh" content="5;url=/"><title>${LOGIN_TITLE}</title></head>
<body style="font:1.1rem/1.6 system-ui,sans-serif;max-width:34rem;margin:15vh auto;padding:0 1.5rem"><h1 style="font-size:1.5rem">${LOGIN_TITLE}</h1>
<p>כדי שמשתמשים אחרים במחשב לא יראו את הנתונים שלך, נכנסים דרך האייקון של CashWatch: לחיצה כפולה על האייקון ליד השעון, או על קיצור הדרך בשולחן העבודה.</p>
<p>הפעלת את CashWatch מהטרמינל? הרץ <code dir="ltr">npm run open</code> באותה תיקייה.</p></body></html>`;

/** הכתובת שהאייקון פותח: כרטיס חד-פעמי מוחלף בעוגייה */
export function openRoute(sessions: Sessions): RequestHandler {
  return (req, res) => {
    // מממשים תמיד קודם: כרטיס שנשאר תקף בחלון שכבר מחובר היה מכניס את מי שמצא אותו
    const redeemed = sessions.redeem(req.query.ticket);
    // רענון או שחזור חלון חוזרים לכאן עם כרטיס שכבר מומש
    if (sessions.valid(req, res)) return res.redirect(303, '/');
    if (!redeemed) return void res.status(401).type('html').send(LOGIN_PAGE);
    sessions.start(req, res);
    res.redirect(303, '/');
  };
}

/**
 * מי מורשה: כניסה דרך האייקון, כרטיס חד-פעמי בכותרת (המגש), או סיסמת דשבורד אם הוגדרה.
 * נבדק בכל בקשה, גם במצב נעול, כי סיסמת הדשבורד יכולה להתגלות רק אחרי פתיחת הנעילה.
 */
export function loginGuard(ctx: AppContext, sessions: Sessions, now?: () => number): RequestHandler {
  const byIp = new Map<string, Throttle>();
  return (req, res, next) => {
    if (sessions.valid(req, res)) return next();
    if (req.headers.authorization?.startsWith('CashWatch ') && sessions.redeem(req.headers.authorization.slice(10))) return next();
    const password = ctx.secrets.dashboardPassword;
    if (!password) {
      if (isApi(req)) return void res.status(401).json({ error: 'הכניסה פגה. פתח את CashWatch מהאייקון שליד השעון.', login: true });
      // העוגייה שייכת ל-127.0.0.1, ולכן סימנייה ישנה ל-localhost עוברת לשם
      if (req.method === 'GET' && hostOf(req.headers.host) === 'localhost' && isLoopbackHost(req.socket.localAddress?.replace('::ffff:', '') ?? '')) return res.redirect(302, `http://127.0.0.1:${req.socket.localPort}/`);
      return void res.status(401).type('html').send(LOGIN_PAGE);
    }
    const ip = req.socket.remoteAddress ?? '';
    const throttle = byIp.get(ip) ?? new Throttle(now);
    const wait = throttle.waitSeconds();
    if (wait) { res.setHeader('Retry-After', String(wait)); deny(req, res, 429, `יותר מדי ניסיונות. נסה שוב בעוד ${wait} שניות.`); return; }
    const h = req.headers.authorization ?? '';
    if (h.startsWith('Basic ')) {
      const given = Buffer.from(Buffer.from(h.slice(6), 'base64').toString('utf8').split(':').slice(1).join(':'));
      const want = Buffer.from(password);
      if (given.length === want.length && timingSafeEqual(given, want)) { byIp.delete(ip); return next(); }
      throttle.fail();
      if (byIp.size >= 1000) byIp.clear();
      byIp.set(ip, throttle);
    }
    res.setHeader('WWW-Authenticate', 'Basic realm="CashWatch", charset="UTF-8"');
    deny(req, res, 401, 'נדרשת התחברות');
  };
}

/** נעול: רק מצב הנעילה והפתיחה זמינים. שום נתון לא יוצא */
export function lockGuard(ctx: AppContext): RequestHandler {
  return (req, res, next) => {
    if (!ctx.settings?.locked || req.path === '/state' || req.path === '/unlock') return next();
    res.status(423).json({ error: 'המערכת נעולה בסיסמה. הזן את הסיסמה בדשבורד.', locked: true });
  };
}

export interface TlsFiles { cert: string; key: string }
export interface ListenPlan {
  /** כתובת ה-HTTP. מחוץ למחשב הזה רק בהיתר מפורש */
  host: string;
  /** האזנה מוצפנת לרשת, בפורט נפרד */
  tls?: TlsFiles & { host: string; port: number };
  /** למה הגישה מהרשת לא נפתחה */
  problem?: string;
}

/** קורא את התעודה ובודק שהיא תקפה ומתאימה למפתח. זורק הסבר בעברית */
export function loadTls(files: TlsFiles, now = Date.now()): { cert: Buffer; key: Buffer; minVersion: 'TLSv1.3' } {
  let cert: Buffer, key: Buffer;
  try { cert = fs.readFileSync(files.cert); key = fs.readFileSync(files.key); }
  catch (e) { throw new Error(`לא הצלחתי לקרוא את קובץ התעודה או המפתח (${(e as NodeJS.ErrnoException).code ?? e})`); }
  let expires: number;
  try { createSecureContext({ cert, key }); expires = Date.parse(new X509Certificate(cert).validTo); }
  catch { throw new Error('התעודה או המפתח פגומים, או שהם לא שייכים זה לזה'); }
  if (expires < now) throw new Error(`תוקף התעודה פג ב-${new Date(expires).toISOString().slice(0, 10)}`);
  return { cert, key, minVersion: 'TLSv1.3' };
}

/**
 * גישה מהרשת דורשת גם סיסמה וגם הצפנה, כי בלי הצפנה מי שמאזין לרשת קורא את הסיסמה ואת הנתונים.
 * אם חסר משהו נשארים ב-127.0.0.1 ומסבירים, ולא חושפים.
 */
export function listenPlan(ctx: AppContext, env: NodeJS.ProcessEnv = process.env): ListenPlan {
  const host = (env.CASHWATCH_HOST || ctx.config.dashboard.host).replace(/^\[|\]$/g, '');
  if (isLoopbackHost(host)) return { host };
  const local = (problem: string): ListenPlan => ({ host: '127.0.0.1', problem: `הגישה מהרשת כבויה, והדשבורד זמין רק במחשב הזה. ${problem}` });
  if (!ctx.secrets.dashboardPassword) {
    return local(ctx.settings?.locked
      ? 'CashWatch נעול, וסיסמת הדשבורד עוד לא ידועה. כדי שהגישה תעבוד גם במצב נעול, מגדירים אותה במשתנה הסביבה DASHBOARD_PASSWORD.'
      : 'חסרה סיסמת דשבורד: מגדירים את משתנה הסביבה DASHBOARD_PASSWORD ומפעילים מחדש.');
  }
  // רק כשמשהו אחר מצפין או מבודד: פרוקסי עם HTTPS, או קונטיינר שהפורט שלו פתוח רק במחשב המארח
  if (env.CASHWATCH_ALLOW_HTTP === '1') return { host };
  const files = { cert: env.CASHWATCH_TLS_CERT ?? '', key: env.CASHWATCH_TLS_KEY ?? '' };
  if (!files.cert || !files.key) return local('חסרה הצפנה, ובלעדיה אפשר ליירט ברשת את הסיסמה ואת הנתונים. איך מגדירים: docs/SECURITY.md, "גישה ממכשיר אחר".');
  const port = Number(env.CASHWATCH_TLS_PORT || 8443);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === ctx.config.dashboard.port) return local(`הפורט ב-CASHWATCH_TLS_PORT לא תקין או כבר בשימוש של הדשבורד: ${env.CASHWATCH_TLS_PORT ?? port}.`);
  try { loadTls(files); } catch (e) { return local(`${(e as Error).message}.`); }
  return { host: '127.0.0.1', tls: { ...files, host, port } };
}
