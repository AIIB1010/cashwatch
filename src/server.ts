import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dns from 'node:dns/promises';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { cancelRun, computeAnalysis, getProgress, isRunning, runDaily, type AppContext } from './app.ts';
import { occurrenceKey } from './engine/analyze.ts';
import { registerTransactions } from './transactions.ts';
import { addDays, todayIn } from './engine/dates.ts';
import { openDashboardWindow } from './openApp.ts';
import { isRunDue } from './schedule.ts';
import { hostGuard, listenPlan, loadTls, lockGuard, loginGuard, openRoute, sameOriginGuard, type ListenPlan } from './access.ts';
import { ensureAccessKey, openUrl, Sessions } from './session.ts';
import { balanceHints, hasFailureScreenshot } from './diagnostics.ts';
import { registerSettingsApi } from './settingsApi.ts';
import { ThrottledError } from './throttle.ts';
import { validationMessage } from './validation.ts';
import { autoBackup } from './backup.ts';
import { withHint } from './scrape/types.ts';
import { getLogo, removeLogo, saveCustomLogo } from './logos.ts';
import { fromHebrewDate, HEBREW_MONTHS } from './engine/hebrewDates.ts';
import { apiV1Router } from './apiV1.ts';
import { cacheUpdate, canAutoInstall, checkForUpdate, checkScraperVersion, downloadInstaller, installedScraperVersion, launchUpdater, projectRootDir, readCachedUpdate, updateForVersion, type UpdateInfo } from './update.ts';
import { cleanupIssuerItems, detectAndFile, explainDetection } from './patterns.ts';

export { APP_VERSION } from './version.ts';
import { APP_VERSION } from './version.ts';

function projectRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++) {
    if (fs.existsSync(path.join(dir, 'web', 'index.html'))) return dir;
    dir = path.dirname(dir);
  }
  throw new Error('לא נמצאה תיקיית web');
}

async function checkAndCacheUpdate(ctx: AppContext): Promise<UpdateInfo> {
  const currentScraper = installedScraperVersion();
  const [info, scraper] = await Promise.all([
    checkForUpdate(ctx.config.update.repo, APP_VERSION),
    currentScraper ? checkScraperVersion(currentScraper) : Promise.resolve(undefined),
  ]);
  const combined = { ...info, scraper };
  cacheUpdate(ctx.store, combined);
  return combined;
}

const recurringSchema = z.object({
  name: z.string().trim().min(1).max(80),
  kind: z.enum(['expense', 'income']),
  accountId: z.string(),
  amount: z.number().positive().max(10_000_000),
  dayOfMonth: z.number().int().min(1).max(31),
  calendar: z.enum(['gregorian', 'hebrew']).default('gregorian'),
  hebrewMonth: z.enum(HEBREW_MONTHS.map((m) => m.id) as [string, ...string[]]).nullable().default(null),
  hebrewYear: z.number().int().min(5000).max(6000).nullable().default(null),
  oneTime: z.boolean().default(false),
  intervalMonths: z.number().int().min(1).max(12).default(1),
  anchorMonth: z.string().regex(/^\d{4}-\d{2}$/).nullable().default(null),
  match: z.string().max(120).nullable().default(null),
  tolerancePct: z.number().min(0).max(1000).default(10),
  graceDays: z.number().int().min(0).max(20).default(3),
  active: z.boolean().default(true),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().default(null),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().default(null),
  note: z.string().max(300).default(''),
}).refine((x) => !x.startDate || !x.endDate || x.startDate <= x.endDate, { path: ['endDate'], message: 'מוקדם מתאריך ההתחלה' });

export function createApp(ctx: AppContext, hooks: { onScheduleChange?: () => void } = {}): express.Express {
  const app = express();
  app.disable('x-powered-by');

  app.use((_req, res, next) => {
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.use(hostGuard(ctx));
  app.use('/api', sameOriginGuard);
  // בדיקת זהות מקומית למגש. מונעת לפתוח בטעות שירות אחר שתפס את פורט 8080.
  app.get('/api/health', (_req, res) => res.json({ service: 'CashWatch', version: APP_VERSION }));

  // API פתוח (v1) – מאומת בטוקן משלו, לכן מורכב לפני סיסמת הדשבורד
  app.use('/api/v1', apiV1Router(ctx));

  const sessions = new Sessions(ctx.store, ctx.dataDir);
  app.get('/open', openRoute(sessions));
  app.use(loginGuard(ctx, sessions));

  // הגנת CSRF: פעולות שמשנות מצב דורשות כותרת מותאמת (מכריחה preflight, שנחסם בבקשות cross-site)
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    if (!['GET', 'HEAD'].includes(req.method) && req.headers['x-requested-with'] !== 'cashwatch') {
      return res.status(403).json({ error: 'חסרה כותרת X-Requested-With' });
    }
    next();
  });
  app.use('/api', lockGuard(ctx));
  app.use('/api/backup', express.json({ limit: '25mb' })); // קובץ גיבוי שלם; כל השאר נשאר מוגבל
  app.use(express.json({ limit: '50kb' }));

  app.get('/api/state', (_req, res) => {
    if (ctx.settings?.locked) return void res.json({ version: APP_VERSION, locked: true });
    const { analysis, findings } = computeAnalysis(ctx);
    const states = new Map(ctx.store.listAlerts(true).map((a) => [a.key, a]));
    const labels = new Map([...ctx.config.banks, ...ctx.config.cards].map((s) => [s.id, s]));
    const statuses = new Map(ctx.store.listSourceStatus().map((x) => [x.sourceId, x]));
    res.json({
      version: APP_VERSION,
      locked: false,
      update: (() => { const u = updateForVersion(readCachedUpdate(ctx.store), APP_VERSION, installedScraperVersion() ?? undefined); return u?.available ? { latest: u.latest, releaseUrl: u.releaseUrl ?? null } : null; })(),
      detection: explainDetection(ctx),
      now: (ctx.nowFn?.() ?? new Date()).toISOString(),
      today: analysis.today,
      running: isRunning(),
      progress: getProgress(),
      schedule: { mode: ctx.config.schedule.mode, times: ctx.config.schedule.times },
      banks: ctx.config.banks.map((b) => ({ id: b.id, label: b.label, provider: b.provider, paused: b.paused, manualBalance: !ctx.store.getBalance(b.id) && !!ctx.store.getAnchor(b.id) })),
      cards: ctx.config.cards.map((c) => ({ id: c.id, label: c.label, provider: c.provider, fundingAccount: c.fundingAccount, paused: c.paused })),
      analysis,
      alerts: findings.filter((f) => states.get(f.key)?.dismissedFingerprint !== f.fingerprint).map((f) => ({ ...f, firstSeen: states.get(f.key)?.firstSeen ?? null, lastNotified: states.get(f.key)?.lastNotified ?? null })),
      ignoredAlerts: findings.filter((f) => states.get(f.key)?.dismissedFingerprint === f.fingerprint),
      sources: [...labels.values()].map((s) => {
        const st = statuses.get(s.id);
        return { id: s.id, label: s.label, provider: s.provider, paused: s.paused, lastAttemptAt: st?.lastAttemptAt ?? null, lastSuccessAt: st?.lastSuccessAt ?? null, lastError: st?.lastError ? withHint(st.lastError) : null, failureScreenshotAvailable: hasFailureScreenshot(ctx.dataDir, s.id, st), balanceHints: balanceHints(ctx.store, ctx.dataDir, s.id), attempts: ctx.store.recentAttempts(s.id, 14) };
      }),
      recurring: ctx.store.listRecurring(),
      runs: ctx.store.listRuns(8),
      notificationChannels: ctx.channels.map((c) => c.name),
    });
  });

  const parseItem = (body: unknown) => {
    const item = recurringSchema.parse(body);
    if (!ctx.config.banks.some((b) => b.id === item.accountId)) throw new z.ZodError([{ code: 'custom', path: ['accountId'], message: 'חשבון לא קיים' }]);
    if (item.calendar === 'hebrew') {
      if (!item.hebrewMonth || !item.hebrewYear || item.dayOfMonth > 30) throw new z.ZodError([{ code: 'custom', path: ['hebrewMonth'], message: 'צריך לבחור יום, חודש ושנה עבריים תקינים' }]);
      const hebrewDate = { year: item.hebrewYear, month: item.hebrewMonth as import('./engine/hebrewDates.ts').HebrewMonth, day: item.dayOfMonth };
      if (item.oneTime) {
        const date = fromHebrewDate(hebrewDate);
        item.startDate = date;
        item.endDate = date;
      } else fromHebrewDate(hebrewDate, true); // מאמת שהחודש קיים בשנת העוגן; יום 30 יכול להיחתך לסוף חודש קצר
      item.anchorMonth = null;
    } else {
      item.hebrewMonth = null;
      item.hebrewYear = null;
      if (item.intervalMonths > 1 && !item.anchorMonth) item.anchorMonth = todayIn(ctx.config.timezone).slice(0, 7);
    }
    if (item.match) { try { new RegExp(item.match, 'i'); } catch { /* יטופל כטקסט רגיל */ } }
    return item;
  };
  const handle = (fn: (req: Request, res: Response) => void | Promise<void>) => async (req: Request, res: Response) => {
    try { await fn(req, res); }
    catch (e) {
      if (res.headersSent) return;
      if (e instanceof z.ZodError) return void res.status(400).json({ error: validationMessage(e) });
      res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  };
  app.post('/api/recurring', handle((req, res) => { res.status(201).json(ctx.store.saveRecurring(parseItem(req.body))); }));
  app.put('/api/recurring/:id', handle((req, res) => {
    const id = Number(req.params.id);
    const old = ctx.store.getRecurring(id);
    if (!old) return void res.status(404).json({ error: 'לא נמצא' });
    // עריכה = המשתמש בדק את הפריט, לכן הוא נחשב מאושר
    res.json(ctx.store.saveRecurring({ ...parseItem(req.body), id, auto: old.auto, autoKey: old.autoKey, reviewed: true }));
  }));
  app.post('/api/recurring/dismiss', handle((req, res) => {
    const body = z.object({ key: z.string().min(1).max(400).optional(), keys: z.array(z.string().min(1).max(400)).max(500).optional() }).parse(req.body);
    const keys = [...(body.keys ?? []), ...(body.key ? [body.key] : [])];
    for (const k of keys) ctx.store.dismiss(k);
    res.json({ ok: true, dismissed: keys.length });
  }));
  app.post('/api/recurring/approve-all', handle((_req, res) => { res.json({ approved: ctx.store.approveAllAuto() }); }));
  app.post('/api/recurring/detect', handle((_req, res) => { res.json({ added: detectAndFile(ctx, true).length }); }));
  app.delete('/api/recurring/dismiss', handle((_req, res) => { res.json({ restored: ctx.store.clearDismissed() }); }));
  /** מועד אחד שטופל או מדולג. POST מסמן, DELETE מבטל */
  const settle = (on: boolean) => handle((req, res) => {
    const id = Number(req.params.id);
    const { date } = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(req.body);
    if (!ctx.store.getRecurring(id)) return void res.status(404).json({ error: 'ההוראה הקבועה לא נמצאה. ייתכן שנמחקה.' });
    ctx.store.settleOccurrence(occurrenceKey(id, date), on, addDays(todayIn(ctx.config.timezone), -60));
    res.json({ ok: true });
  });
  app.post('/api/recurring/:id/settle', settle(true));
  app.delete('/api/recurring/:id/settle', settle(false));
  app.delete('/api/recurring/:id', handle((req, res) => {
    if (!ctx.store.deleteRecurring(Number(req.params.id))) return void res.status(404).json({ error: 'לא נמצא' });
    res.json({ ok: true });
  }));

  const cardChargeConfirmation = z.object({
    sourceId: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    fundingAccount: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    amount: z.number().finite().negative(),
    state: z.enum(['paid', 'not-paid']).optional(),
  });
  app.post('/api/card-charges/confirm', handle((req, res) => {
    const c = cardChargeConfirmation.parse(req.body);
    if (!ctx.config.cards.some((x) => x.id === c.sourceId) || !ctx.config.banks.some((x) => x.id === c.fundingAccount)) return void res.status(404).json({ error: 'חיוב או חשבון לא נמצאו' });
    ctx.store.confirmCardCharge(c.sourceId, c.fundingAccount, c.date, c.amount, new Date().toISOString(), c.state ?? 'paid');
    res.json({ ok: true });
  }));
  app.delete('/api/card-charges/confirm', handle((req, res) => {
    const c = cardChargeConfirmation.parse(req.body);
    res.json({ ok: ctx.store.unconfirmCardCharge(c.sourceId, c.fundingAccount, c.date, c.amount) });
  }));

  // סמלים מדויקים למזרחי ולכאל כלולים בחבילה; העלאה ידנית נשארת בעדיפות. שאר הספקים משתמשים בסמל האתר.
  app.get('/api/logos/:provider', async (req, res) => {
    const provider = String(req.params.provider);
    const configured = [...ctx.config.banks, ...ctx.config.cards].some((x) => x.provider === provider);
    const logoDir = path.join(ctx.dataDir, 'logos');
    const custom = ['mizrahi', 'visaCal'].includes(provider) && fs.existsSync(path.join(logoDir, `${provider}.custom`));
    const bundledName = provider === 'mizrahi' ? 'mizrahi.svg' : provider === 'visaCal' ? 'visaCal.png' : null;
    const bundled = bundledName ? path.join(projectRoot(), 'web', 'logos', bundledName) : null;
    const file = configured && /^[a-zA-Z]+$/.test(provider)
      ? (bundled && !custom && fs.existsSync(bundled) ? bundled : await getLogo(logoDir, provider))
      : null;
    if (!file) return void res.status(404).end();
    res.set('Cache-Control', 'private, no-cache').sendFile(path.resolve(file));
  });
  // החלפת אייקון ידנית (אם האייקון שהורד שגוי): גוף הבקשה = קובץ התמונה (PNG/ICO/JPG/GIF עד 300KB)
  app.put('/api/logos/:provider', express.raw({ type: '*/*', limit: '400kb' }), (req, res) => {
    const provider = String(req.params.provider);
    const configured = [...ctx.config.banks, ...ctx.config.cards].some((x) => x.provider === provider);
    if (!configured || !/^[a-zA-Z]+$/.test(provider)) return void res.status(404).json({ error: 'ספק לא מוכר' });
    const logoDir = path.join(ctx.dataDir, 'logos');
    if (!Buffer.isBuffer(req.body) || !saveCustomLogo(logoDir, provider, req.body)) return void res.status(400).json({ error: 'הקובץ אינו תמונה תקינה (PNG / ICO / JPG / GIF עד 300KB)' });
    if (provider === 'mizrahi' || provider === 'visaCal') fs.writeFileSync(path.join(logoDir, `${provider}.custom`), 'custom');
    res.json({ ok: true });
  });
  app.delete('/api/logos/:provider', (req, res) => {
    const provider = String(req.params.provider);
    if (!/^[a-zA-Z]+$/.test(provider)) return void res.status(400).json({ error: 'ספק לא תקין' });
    const logoDir = path.join(ctx.dataDir, 'logos');
    removeLogo(logoDir, provider);
    if (provider === 'mizrahi' || provider === 'visaCal') fs.rmSync(path.join(logoDir, `${provider}.custom`), { force: true });
    res.json({ ok: true });
  });

  // ---------- עדכון גרסה מ-GitHub ----------
  let applyState: { state: 'idle' | 'downloading' | 'installing' | 'installed' | 'error'; message?: string } = { state: 'idle' };
  const launchStatusPath = path.join(projectRootDir(), 'data', 'update-launch.json');
  const writeLaunchStatus = (state: string, message = '') => {
    try { fs.mkdirSync(path.dirname(launchStatusPath), { recursive: true }); fs.writeFileSync(launchStatusPath, JSON.stringify({ state, message, at: new Date().toISOString() }), 'utf8'); } catch { /* דיווח ב-applyState נשאר זמין כל עוד השרת פעיל */ }
  };
  const updateView = () => ({
    current: APP_VERSION, autoCheck: ctx.config.update.autoCheck, repo: ctx.config.update.repo, canAutoInstall: canAutoInstall(),
    info: updateForVersion(readCachedUpdate(ctx.store), APP_VERSION, installedScraperVersion() ?? undefined), apply: (() => {
      if (applyState.state === 'error' || applyState.state === 'downloading' || applyState.state === 'installing') return applyState;
      try {
        const status = JSON.parse(fs.readFileSync(launchStatusPath, 'utf8').replace(/^\uFEFF/, '')) as { state?: string; message?: string };
        if (status.state === 'installed') return { state: 'installed' as const, message: `העדכון הושלם. הגרסה הפעילה היא ${APP_VERSION}.` };
        if (status.state === 'failed') return { state: 'error' as const, message: status.message || 'המתקין נכשל; פרטים נשמרו ב-data/update.log וב-data/update-installer.log.' };
      } catch { /* קובץ המצב עדיין לא נוצר */ }
      return applyState;
    })(),
  });
  const doCheck = () => checkAndCacheUpdate(ctx);
  app.get('/api/update', (_req, res) => { res.json(updateView()); });
  app.post('/api/update/check', handle(async (_req, res) => { await doCheck(); res.json(updateView()); }));
  app.put('/api/update/settings', handle((req, res) => {
    if (!ctx.settings) return void res.status(400).json({ error: 'לא רלוונטי במצב הזה' });
    const b = z.object({ autoCheck: z.boolean().optional() }).parse(req.body);
    // מאגר העדכונים לא ניתן לשינוי מכאן: מי שמשנה אותו קובע איזה קובץ הרצה יותקן
    ctx.settings.updateConfig((c) => { if (b.autoCheck !== undefined) c.update.autoCheck = b.autoCheck; });
    res.json(updateView());
  }));
  app.post('/api/update/apply', handle(async (_req, res) => {
    if (!canAutoInstall()) return void res.status(400).json({ error: 'עדכון אוטומטי זמין רק בהתקנה מקובץ ההתקנה של Windows. הורד את הגרסה החדשה מדף ה-Release.' });
    if (applyState.state === 'downloading' || applyState.state === 'installing') return void res.status(409).json({ error: 'עדכון כבר מתבצע' });
    if (isRunning()) return void res.status(409).json({ error: 'מתבצע איסוף נתונים כרגע. נסה שוב בעוד כמה דקות.' });
    const info = await doCheck();
    if (!info.available) return void res.status(400).json({ error: info.error ?? 'אין גרסה חדשה' });
    try { fs.rmSync(launchStatusPath, { force: true }); } catch { /* ניסיון חדש ידרוס את מצב הקודם */ }
    applyState = { state: 'downloading', message: `מוריד את ${info.latest}…` };
    res.status(202).json(updateView());
    void (async () => {
      try {
        const file = await downloadInstaller(info, path.join(ctx.dataDir, 'updates'), undefined, (received, total) => {
          const mb = (received / 1_000_000).toFixed(1);
          const message = total
            ? `מוריד את ${info.latest}… ${Math.floor(received / total * 100)}% (${mb}/${(total / 1_000_000).toFixed(1)} MB)`
            : `מוריד את ${info.latest}… ${mb} MB`;
          applyState = { state: 'downloading', message };
        });
        applyState = { state: 'installing', message: 'מתקין… התוכנה תיסגר ותיפתח מחדש (נתונים והגדרות נשמרים)' };
        ctx.log(`⬆️ מעדכן ל-${info.latest}`);
        await launchUpdater(file, projectRootDir());
        setTimeout(() => process.exit(0), 1500);
            } catch (e) {
        applyState = {
          state: 'error',
          message: e instanceof Error ? e.message : String(e),
        };

        // זהו סטטוס התצוגה של CashWatch בלבד.
        // סטטוס PowerShell נשמר בנפרד ב-update-ps-status.json.
        writeLaunchStatus('failed', applyState.message);

        ctx.log(`❌ העדכון נכשל: ${applyState.message}`);
        ctx.log('לצורך אבחון: בדוק data/update-node.log, data/update.log ו-data/update-installer.log');
      }
    })();
  }));

  // פתיחת נעילת הסיסמה (פעם אחת אחרי הפעלת המחשב)
  app.post('/api/unlock', async (req, res) => {
    if (!ctx.settings) return void res.status(400).json({ error: 'לא רלוונטי במצב הזה' });
    const pass = typeof req.body?.passphrase === 'string' ? req.body.passphrase.slice(0, 200) : '';
    try {
      await ctx.settings.unlock(pass);
      ctx.log('🔓 המערכת נפתחה');
      flushStoreNotices(ctx);
      startupCleanup(ctx);
      res.json({ ok: true });
    } catch (e) {
      if (e instanceof ThrottledError) return void res.status(429).set('Retry-After', String(e.seconds)).json({ error: e.message });
      const wrong = e instanceof Error && e.message === 'סיסמה שגויה';
      if (!wrong) ctx.log(`❌ פתיחת הנעילה נכשלה: ${e instanceof Error ? e.message : e}`);
      res.status(wrong ? 401 : 500).json({ error: e instanceof Error ? e.message : 'סיסמה שגויה' });
    }
  });

  // דופק מפורש מפעולות משתמש. בקשות polling של הדשבורד לא מאריכות את זמן הנעילה.
  app.post('/api/activity', (_req, res) => {
    if (!ctx.settings || ctx.settings.locked) return void res.status(423).json({ locked: true });
    ctx.settings.recordActivity();
    res.json({ ok: true });
  });

  app.post('/api/run', (req, res) => {
    if (isRunning()) return void res.status(409).json({ error: 'ריצה כבר מתבצעת' });
    const failedOnly = req.body?.failedOnly === true;
    const source = req.body?.source;
    if (source !== undefined && ![...ctx.config.banks, ...ctx.config.cards].some((s) => s.id === source)) return void res.status(404).json({ error: 'המקור לא נמצא' });
    runDaily(ctx, source ? 'manual-one' : failedOnly ? 'manual-failed' : 'manual', { force: true, quick: true, failedOnly, only: source ? [source] : undefined }).catch((e) => ctx.log(`ריצה ידנית נכשלה: ${e instanceof Error ? e.message : e}`));
    res.status(202).json({ started: true });
  });

  registerSettingsApi(app, ctx, hooks);
  registerTransactions(app, ctx);

  app.post('/api/run/cancel', (_req, res) => { res.json({ canceled: cancelRun() }); });

  if (!ctx.config.dashboard.headless) app.use(express.static(path.join(projectRoot(), 'web'), {
    extensions: ['html'],
    // קבצי הממשק לא מכילים נתונים: נשמרים בדפדפן ונבדקים מול השרת בכל טעינה, כך שעדכון גרסה נראה מיד
    setHeaders: (res) => { res.setHeader('Cache-Control', 'no-cache'); },
  }));

  // תשובת שגיאה אחידה, בלי stack ובלי נתיבים מהמחשב
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    const e = err as { status?: number; type?: string };
    const status = e.status && e.status >= 400 && e.status < 500 ? e.status : 500;
    if (status === 500) ctx.log(`❌ שגיאת שרת ב-${req.method} ${req.path}: ${err instanceof Error ? err.message : err}`);
    res.status(status).json({ error: e.type === 'entity.parse.failed' ? 'גוף הבקשה אינו JSON תקין' : e.type === 'entity.too.large' ? 'הבקשה גדולה מדי' : status === 500 ? 'שגיאה פנימית. הפרטים ביומן.' : 'בקשה לא תקינה' });
  });
  return app;
}

/** הודעות מההמרה להצפנה נאספות לפני שיש יומן */
export function flushStoreNotices(ctx: AppContext): void {
  for (const n of ctx.store.notices.splice(0)) ctx.log(n);
  ctx.store.log = ctx.log;
}

function startupCleanup(ctx: AppContext): void {
  try { const n = cleanupIssuerItems(ctx.store); if (n) ctx.log(`🧹 הוסרו ${n} הוראות קבועות אוטומטיות שהן חיובי כרטיס אשראי`); } catch { /* לא קריטי */ }
}

async function isOnline(): Promise<boolean> {
  try {
    await Promise.race([dns.lookup('www.google.com'), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 6000))]);
    return true;
  } catch { return false; }
}

/** האזנה מוצפנת לרשת. כשל כאן לא מפיל את הדשבורד המקומי */
export function startTls(app: express.Express, tls: NonNullable<ListenPlan['tls']>, problem: (m: string) => void, log: (m: string) => void): https.Server {
  const server = https.createServer(loadTls(tls), app);
  server.on('error', (e: NodeJS.ErrnoException) => problem(`הגישה מהרשת לא נפתחה: ${e.code === 'EADDRINUSE' ? `פורט ${tls.port} תפוס` : e.message}. הדשבורד במחשב הזה עובד כרגיל.`));
  server.listen(tls.port, tls.host, () => log(`🔐 גישה מהרשת: https, פורט ${tls.port}`));
  // תעודה שחודשה נטענת בלי הפעלה מחדש. תעודה פגומה לא מחליפה את הקיימת
  const stamp = () => [tls.cert, tls.key].map((f) => fs.statSync(f, { throwIfNoEntry: false })?.mtimeMs).join();
  let loaded = stamp();
  const reload = setInterval(() => {
    const now = stamp();
    if (now === loaded) return;
    try { server.setSecureContext(loadTls(tls)); loaded = now; log('🔐 התעודה החדשה נטענה'); }
    catch (e) { loaded = now; problem(`התעודה החדשה לא נטענה: ${(e as Error).message}. ממשיכים עם הקודמת.`); }
  }, 3600_000);
  reload.unref();
  server.on('close', () => clearInterval(reload));
  return server;
}

/**
 * הפעלת השרת + מתזמן חכם: כל 5 דקות בודק אם הגיע הזמן לבדיקה יומית.
 * מצב auto: פעם ביום, ברגע שהמחשב דלוק (אין שעה קבועה). אם המחשב היה כבוי/במצב שינה – ירוץ ברגע שיתעורר.
 */
export function startServer(ctx: AppContext): { close: () => void } {
  const app = createApp(ctx);
  let port = ctx.config.dashboard.port;
  ensureAccessKey(ctx.dataDir);
  const plan = listenPlan(ctx);
  const { host } = plan;
  const netProblem = (m: string) => { ctx.log(`⚠️ ${m}`); ctx.settings?.warnings.push(m); };
  if (plan.problem) netProblem(plan.problem);
  flushStoreNotices(ctx);
  const server = http.createServer(app);
  const portFile = path.join(ctx.dataDir, 'dashboard-port.json');
  let portTries = 0;
  server.on('listening', () => {
    const address = server.address();
    if (address && typeof address === 'object') port = address.port;
    ctx.config.dashboard.port = port;
    try { ctx.settings?.updateConfig((c) => { c.dashboard.port = port; }); } catch (e) { ctx.log(`⚠️ לא הצלחתי לשמור את הפורט שנבחר: ${(e as Error).message}`); }
    try { fs.writeFileSync(portFile, JSON.stringify({ service: 'CashWatch', pid: process.pid, port, version: APP_VERSION })); } catch { /* לא מונע מהדשבורד לעלות */ }
    const url = `http://${host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host}:${port}`;
    ctx.log(`📊 דשבורד: ${url}`);
    if (!ctx.settings?.locked) startupCleanup(ctx);
    else {
      ctx.log('🔒 המערכת נעולה בסיסמה – פתח את CashWatch והזן סיסמה כדי שהבדיקות יחזרו לרוץ');
      void import('./notify/desktop.ts').then((m) => m.sendDesktopNotification('CashWatch נעול', 'פתח את CashWatch והזן את סיסמת הנעילה כדי שהבדיקות האוטומטיות יתחילו')).catch(() => {});
    }
    if (!process.env.CASHWATCH_NO_OPEN && !ctx.config.dashboard.headless && process.stdout.isTTY && ['win32', 'darwin'].includes(process.platform)) openDashboardWindow(openUrl(url, ctx.dataDir), ctx.dataDir);
    else if (process.stdout.isTTY) console.log('כדי להיכנס לדשבורד: npm run open'); // הקישור עצמו לא נכתב ליומן
  });
  server.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code === 'EADDRINUSE' && portTries < 40 && port < 65535) {
      portTries++;
      port++;
      ctx.log(`ℹ️ פורט ${ctx.config.dashboard.port} תפוס; פותח את CashWatch בפורט פנוי ${port}`);
      setTimeout(() => server.listen(port, host), 150);
      return;
    }
    ctx.log(`❌ שרת CashWatch לא הצליח להיפתח: ${e.message}`);
    process.exit(1);
  });
  server.listen(port, host);
  const tlsServer = plan.tls ? startTls(app, plan.tls, netProblem, ctx.log) : null;

  const tick = async () => {
    try {
      const c = ctx.config;
      if (ctx.settings?.locked) return; // נעול בסיסמה – מחכים שהמשתמש יפתח בדשבורד
      if (ctx.settings) await autoBackup(ctx.settings, ctx.log);
      if (isRunning() || (!c.banks.length && !c.cards.length)) return;
      const lastOk = ctx.store.lastSuccessfulRun();
      const lastAttempt = ctx.store.lastRunStartedAt();
      const now = new Date();
      const today = todayIn(c.timezone, now);
      const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: c.timezone, hour: '2-digit', hourCycle: 'h23' }).format(now));
      const nextDayCardSources = [...new Set(computeAnalysis(ctx).analysis.cardCharges
        .filter((x) => x.state === 'upcoming' && x.date === addDays(today, 1))
        .map((x) => x.sourceId))];
      const preDebitKey = `pre_debit_refresh:${today}`;
      const due = isRunDue({
        mode: c.schedule.mode, times: c.schedule.times, timeZone: c.timezone, now,
        lastOkAt: lastOk ? new Date(lastOk) : null, lastAttemptAt: lastAttempt ? new Date(lastAttempt) : null,
        minIntervalHours: c.schedule.catchUpHours, retryHours: c.schedule.retryHours,
      });
      if (due) {
        if (!(await isOnline())) { ctx.log('אין חיבור לאינטרנט כרגע – אנסה שוב בעוד כמה דקות'); return; }
        ctx.log('⏰ הגיע הזמן לבדיקה – מריץ');
        await runDaily(ctx, 'auto');
        if (hour >= 23 && nextDayCardSources.length) ctx.store.setKv(preDebitKey, new Date().toISOString());
        return;
      }
      // שעה לפני חצות: מושכים מחדש רק את חברות האשראי שיש להן חיוב מחר.
      // זה מצמצם פער בין תחזית הבוקר לבין הסכום הסופי, בלי להיכנס שוב לכל הבנקים.
      if (hour < 23 || !nextDayCardSources.length || ctx.store.getKv(preDebitKey)) return;
      if (!(await isOnline())) { ctx.log('אין חיבור לאינטרנט לרענון חיובי מחר – אנסה שוב בעוד כמה דקות'); return; }
      ctx.store.setKv(preDebitKey, new Date().toISOString());
      ctx.log(`🌙 מרענן לפני חיוב מחר: ${nextDayCardSources.length} כרטיסים`);
      await runDaily(ctx, 'pre-debit', { only: nextDayCardSources });
    } catch (e) {
      ctx.log(`בדיקה מתוזמנת נכשלה: ${e instanceof Error ? e.message : e}`);
    }
  };
  // בדיקת גרסה חדשה: פעם ביום (אפשר לכבות בהגדרות); התראת מסך פעם אחת לכל גרסה
  const updateTick = async () => {
    try {
      if (!ctx.config.update.autoCheck) return;
      const last = readCachedUpdate(ctx.store)?.checkedAt;
      if (last && Date.now() - new Date(last).getTime() < 23 * 3600_000) return;
        const info = await checkAndCacheUpdate(ctx);
      const noticeKey = info.available ? `cashwatch:${info.latest}` : info.scraper?.available ? `scraper:${info.scraper.latest}` : '';
      if (noticeKey && ctx.store.getKv('update_notified') !== noticeKey) {
        ctx.store.setKv('update_notified', noticeKey);
        const body = info.available
          ? `גרסת CashWatch ${info.latest} זמינה. היכנס להגדרות ← עדכונים כדי לעדכן.`
          : `נמצאה גרסת גירוד ${info.scraper?.latest}. GitHub בודק תאימות; עדכון יופיע לאחר שהבדיקות יעברו.`;
        void import('./notify/desktop.ts').then((m) => m.sendDesktopNotification('CashWatch: יש עדכון לבדיקה', body)).catch(() => {});
      }
    } catch { /* לא קריטי */ }
  };
  const updFirst = process.env.CASHWATCH_NO_CATCHUP ? null : setTimeout(updateTick, 3 * 60_000);
  const updEvery = process.env.CASHWATCH_NO_CATCHUP ? null : setInterval(updateTick, 6 * 3600_000);
  const disabled = !!process.env.CASHWATCH_NO_CATCHUP;
  const first = disabled ? null : setTimeout(tick, 90_000); // מחכים דקה וחצי אחרי עליית המחשב/הרשת
  const every = disabled ? null : setInterval(tick, 5 * 60_000);
  const autoLock = setInterval(() => {
    if (isRunning()) return;
    if (ctx.settings?.lockIfIdle()) {
      ctx.log('🔒 נעילה אוטומטית לאחר זמן חוסר פעילות');
      void import('./notify/desktop.ts').then((m) => m.sendDesktopNotification('CashWatch ננעל', 'המערכת ננעלה אחרי זמן חוסר פעילות. פתח את CashWatch והזן את סיסמת הנעילה.')).catch(() => {});
    }
  }, 15_000);
  ctx.log(ctx.config.schedule.mode === 'auto' ? '⏰ מצב אוטומטי: בדיקה אחת ביום, ברגע שהמחשב דלוק' : `⏰ בדיקה בשעות קבועות: ${ctx.config.schedule.times.join(', ')} (ואם המחשב היה כבוי – ברגע שיידלק)`);
  return { close: () => { if (first) clearTimeout(first); if (every) clearInterval(every); clearInterval(autoLock); if (updFirst) clearTimeout(updFirst); if (updEvery) clearInterval(updEvery); server.close(() => { try { const saved = JSON.parse(fs.readFileSync(portFile, 'utf8')); if (saved.pid === process.pid) fs.rmSync(portFile, { force: true }); } catch { /* no marker */ } }); tlsServer?.close(); } };
}
