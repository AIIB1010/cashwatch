import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { AppContext } from './app.ts';
import type { Config } from './config.ts';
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
    deny(req, res, 421, 'הכתובת הזו לא מורשית לגשת ל-CashWatch. פתח דרך http://localhost, או הוסף את שם המחשב בהגדרות ← "API ואינטגרציות" ← "שמות מורשים".');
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

/** סיסמת דשבורד (אופציונלית). נבדקת בכל בקשה, גם במצב נעול, כי היא יכולה להתגלות רק אחרי פתיחת הנעילה */
export function passwordGuard(ctx: AppContext, now?: () => number): RequestHandler {
  const byIp = new Map<string, Throttle>();
  return (req, res, next) => {
    const password = ctx.secrets.dashboardPassword;
    if (!password) return next();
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

/** האזנה מחוץ למחשב הזה דורשת סיסמה. בלי סיסמה חוזרים ל-127.0.0.1 במקום לחשוף את הנתונים לרשת */
export function safeListenHost(ctx: AppContext): string {
  const { host } = ctx.config.dashboard;
  if (isLoopbackHost(host.replace(/^\[|\]$/g, '')) || ctx.secrets.dashboardPassword) return host;
  ctx.log(ctx.settings?.locked
    ? '⚠️ המערכת נעולה וסיסמת הדשבורד לא ידועה עדיין, ולכן ההאזנה היא רק במחשב הזה. להאזנה ברשת גם במצב נעול הגדר את משתנה הסביבה DASHBOARD_PASSWORD.'
    : `⚠️ dashboard.host הוא ${host} אבל לא הוגדרה סיסמת דשבורד. מאזין רק במחשב הזה (127.0.0.1). הגדר DASHBOARD_PASSWORD כדי לפתוח לרשת.`);
  return '127.0.0.1';
}
