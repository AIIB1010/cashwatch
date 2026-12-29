import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import express, { type Request, type Response } from 'express';
import { z } from 'zod';
import { computeAnalysis, isRunning, pausedSources, type AppContext } from './app.ts';
import { PROVIDERS, providerById } from './providers.ts';
import { buildChannel, buildAlertMessage, dispatchWithWhatsAppDailyCap, type ChannelType } from './notify/channels.ts';
import { balanceHints, deleteDiagnostics, hasFailureScreenshot, legacyDiagnosticFiles, readDiagnostic } from './diagnostics.ts';
import { addDays, todayIn } from './engine/dates.ts';
import { detectAndFile } from './patterns.ts';
import { deleteLegacySecretsFile, legacySecretsPath } from './settings.ts';
import { createApiToken, hasApiToken, revokeApiToken } from './apiV1.ts';
import { sendWebhook } from './webhooks.ts';
import { targetProblem } from './safeRequest.ts';
import { ThrottledError } from './throttle.ts';
import { validationMessage } from './validation.ts';
import { redact, secretValues } from './logger.ts';
import { MIN_PASSPHRASE, shredFile } from './crypto.ts';
import { applyBackup, BackupError, buildBackupData, decryptBackup, encryptBackup, MAX_BACKUP_CHARS, readAutoBackup, summarizeBackup, summarizeCurrent, type BackupData } from './backup.ts';
import { scrapeAll } from './scrape/runner.ts';
import { scrapeWithInteractiveRecovery } from './scrape/interactiveRecovery.ts';
import { withHint } from './scrape/types.ts';
import { BrowserLaunchError } from './scrape/browsers.ts';

interface Job {
  id: string;
  kind: 'test' | 'login';
  sourceId: string;
  state: 'running' | 'done' | 'error';
  startedAt: string;
  finishedAt?: string;
  message?: string;
  result?: unknown;
  error?: string;
}

const jobs = new Map<string, Job>();
const hasRunningJob = () => [...jobs.values()].some((j) => j.state === 'running');

function newJob(kind: Job['kind'], sourceId: string): Job {
  const job: Job = { id: randomUUID(), kind, sourceId, state: 'running', startedAt: new Date().toISOString() };
  jobs.set(job.id, job);
  for (const [id, j] of jobs) if (jobs.size > 40 && j.state !== 'running') jobs.delete(id);
  return job;
}

const maskNum = (n: string) => (n.length > 4 ? `…${n.slice(-4)}` : n);
const fail = (res: Response, code: number, error: string) => res.status(code).json({ error });

const sourceBody = z.object({
  kind: z.enum(['bank', 'card']).optional(),
  provider: z.string().optional(),
  label: z.string().trim().max(60).optional().default(''),
  alertBelow: z.number().min(-1_000_000).max(10_000_000).optional(),
  overdraftLimit: z.number().min(0).max(10_000_000).optional(),
  /** ריק = בחירה אוטומטית */
  accountNumber: z.string().trim().max(40).regex(/^[\d\s/.-]*$/, 'ספרות ומקפים בלבד').optional(),
  fundingAccount: z.string().optional(),
  billingDay: z.number().int().min(1).max(31).nullable().optional(),
  chargeMatch: z.string().max(120).nullable().optional(),
  cardOverrides: z.record(z.string().regex(/^\d{4}$/, '4 ספרות אחרונות של הכרטיס'), z.string()).optional(),
  credentials: z.record(z.string(), z.string().max(200)).optional(),
});

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'כותבים שעה בפורמט 07:00');
const generalBody = z.object({
  schedule: z.object({ mode: z.enum(['auto', 'fixed']).optional(), times: z.array(hhmm).min(1).max(6).optional() }).optional(),
  horizonDays: z.number().int().min(7).max(120).optional(),
  alerts: z.object({ reminderHours: z.number().min(1).max(168), okDigest: z.enum(['never', 'weekly', 'daily']) }).optional(),
  publicUrl: z.string().max(200).nullable().optional(),
  autoDetect: z.boolean().optional(),
  historyDays: z.number().int().min(60).max(730).optional(),
  autoLockMinutes: z.number().int().min(0).max(480).optional(),
  timezone: z.string().refine((tz) => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } }, 'אזור זמן לא תקין').optional(),
});

const notifBody = z.object({
  desktop: z.object({ enabled: z.boolean() }).optional(),
  email: z.object({
    enabled: z.boolean(), address: z.string().trim().max(120), password: z.string().max(200).optional(),
    host: z.string().max(120).optional(), port: z.number().int().min(1).max(65535).optional(), secure: z.boolean().optional(),
    to: z.string().max(300).optional(), from: z.string().max(120).optional(),
  }).optional(),
  whatsapp: z.object({ enabled: z.boolean(), apiKey: z.string().max(100).optional() }).optional(),
});

/** הגדרות SMTP מוכנות לפי דומיין – כדי שהמשתמש יצטרך להקליד רק כתובת וסיסמה */
const EMAIL_PRESETS: Record<string, { host: string; port: number; secure: boolean; name: string }> = {
  'gmail.com': { host: 'smtp.gmail.com', port: 587, secure: false, name: 'Gmail' },
  'googlemail.com': { host: 'smtp.gmail.com', port: 587, secure: false, name: 'Gmail' },
  'yahoo.com': { host: 'smtp.mail.yahoo.com', port: 465, secure: true, name: 'Yahoo' },
  'icloud.com': { host: 'smtp.mail.me.com', port: 587, secure: false, name: 'iCloud' },
  'me.com': { host: 'smtp.mail.me.com', port: 587, secure: false, name: 'iCloud' },
};
const presetFor = (address: string) => EMAIL_PRESETS[address.split('@')[1]?.toLowerCase() ?? ''];

export function registerSettingsApi(app: express.Express, ctx: AppContext, hooks: { onScheduleChange?: () => void } = {}): void {
  const settings = ctx.settings;
  const verifySensitiveChange = async (value: unknown) => {
    if (!settings?.passphraseMode) return;
    if (typeof value !== 'string' || !value) throw new Error('נדרשת סיסמת הנעילה כדי לשנות פרטי התראות או Webhook.');
    await settings.verifyPassphrase(value);
  };
  const guard = async (_req: Request, res: Response, fn: () => unknown): Promise<unknown> => {
    if (!settings) return fail(res, 400, 'ההגדרות במצב הזה הן לקריאה בלבד');
    if (settings.locked) return fail(res, 423, 'המערכת נעולה בסיסמה. הזן את הסיסמה בדשבורד כדי לערוך הגדרות.');
    try { return await fn(); } catch (e) {
      if (e instanceof ThrottledError) return res.status(429).set('Retry-After', String(e.seconds)).json({ error: e.message });
      if (e instanceof z.ZodError) return fail(res, 400, validationMessage(e));
      return fail(res, 400, e instanceof Error ? e.message : String(e));
    }
  };
  const profileDir = (id: string) => path.join(ctx.dataDir, 'browser-profiles', id);

  const view = () => {
    const c = ctx.config, sec = ctx.secrets;
    const status = new Map(ctx.store.listSourceStatus().map((s) => [s.sourceId, s]));
    const credView = (id: string, provider: string) => {
      const info = providerById(provider);
      const have = sec.sources[id] ?? {};
      const values: Record<string, string> = {};
      const present: Record<string, boolean> = {};
      for (const f of info?.fields ?? []) {
        present[f.key] = !!have[f.key];
        if (!f.secret && have[f.key]) values[f.key] = have[f.key]!;
      }
      return { values, present };
    };
    const src = (kind: 'bank' | 'card', x: { id: string; provider: string; label: string; paused?: boolean }, extra: object) => ({
      id: x.id, kind, paused: !!x.paused, provider: x.provider, label: x.label, ...extra, credentials: credView(x.id, x.provider),
      status: status.get(x.id) ? { ...status.get(x.id)!, lastError: status.get(x.id)!.lastError ? withHint(status.get(x.id)!.lastError!) : null, failureScreenshotAvailable: hasFailureScreenshot(ctx.dataDir, x.id, status.get(x.id)!) } : null, hasProfile: fs.existsSync(profileDir(x.id)),
    });
    const n = c.notifications;
    return {
      providers: PROVIDERS,
      general: { timezone: c.timezone, schedule: { mode: c.schedule.mode, times: c.schedule.times }, horizonDays: c.horizonDays, alerts: c.alerts, publicUrl: c.dashboard.publicUrl ?? null, autoDetect: c.recurring.autoDetect, dismissedPatterns: settings?.locked ? 0 : ctx.store.getDismissed().size, historyDays: c.scraping.historyDays },
      sources: [
        ...c.banks.map((b) => src('bank', b, { alertBelow: b.alertBelow, overdraftLimit: b.overdraftLimit, accountNumber: b.accountNumber ?? '', accounts: JSON.parse(ctx.store.getKv(`bank_accounts:${b.id}`) ?? '[]') as string[] })),
        ...c.cards.map((k) => src('card', k, { fundingAccount: k.fundingAccount, billingDay: k.billingDay ?? null, chargeMatch: k.chargeMatch ?? null, cardOverrides: k.cardOverrides, detectedCards: ctx.store.listCardRefs(k.id) })),
      ],
      notifications: {
        desktop: { enabled: n.desktop.enabled },
        email: {
          enabled: n.email.enabled, address: n.email.user, hasPassword: !!sec.smtpPassword, preset: presetFor(n.email.user)?.name ?? null,
          advanced: { host: n.email.host, port: n.email.port, secure: n.email.secure, from: n.email.from, to: (Array.isArray(n.email.to) ? n.email.to : [n.email.to]).join(', ') },
        },
        whatsapp: { enabled: n.whatsapp.enabled, hasKey: !!sec.pingwa?.apiKey },
      },
      api: { hasToken: hasApiToken(ctx.store), webhookUrl: c.integrations.webhookUrl, healthcheckUrl: c.healthcheckUrl ?? '', hasWebhookSecret: !!sec.webhookSecret, allowLan: c.integrations.allowLan, allowedHosts: c.dashboard.allowedHosts, headless: c.dashboard.headless, port: c.dashboard.port, host: c.dashboard.host },
      security: { locked: !!settings?.locked, passphrase: !!settings?.passphraseMode, autoLockMinutes: c.security.autoLockMinutes, platform: process.platform, minPassphrase: MIN_PASSPHRASE, warnings: [...(settings?.keyUnprotected ? ['Windows לא הצליח להגן על מפתח ההצפנה, והוא שמור בקובץ רגיל. מי שמעתיק את תיקיית הנתונים יכול לקרוא אותה. הפעל מחדש את CashWatch, או הפעל נעילה בסיסמה.'] : []), ...(settings?.warnings ?? [])] },
      editable: !!settings,
      legacyDiagnostics: settings ? legacyDiagnosticFiles(ctx.dataDir).length : 0,
      legacySecretsFile: !!settings && fs.existsSync(legacySecretsPath()) && Object.keys(sec.sources).length > 0,
    };
  };

  app.get('/api/settings', (_req, res) => res.json(view()));

  // מחיקה מאובטחת של secrets.yaml הישן (טקסט גלוי). רק בלחיצת משתמש, ורק אם הסיסמאות כבר שמורות מוצפנות במערכת
  app.post('/api/settings/legacy-secrets/delete', (req, res) => guard(req, res, () => {
    if (!settings) return fail(res, 400, 'ההגדרות במצב הזה הן לקריאה בלבד');
    if (!Object.keys(ctx.secrets.sources).length) return fail(res, 409, 'עוד לא שמורות סיסמאות מוצפנות במערכת, לכן לא מוחקים את הקובץ');
    res.json({ deleted: deleteLegacySecretsFile(legacySecretsPath()) });
  }));

  // צילומי כשל וקובצי debug גלויים מגרסאות קודמות. רק בלחיצת משתמש, ורק שמות מרשימה סגורה
  app.post('/api/settings/legacy-diagnostics/delete', (req, res) => guard(req, res, () => {
    const files = legacyDiagnosticFiles(ctx.dataDir);
    for (const f of files) shredFile(f);
    res.json({ deleted: files.length });
  }));

  // ---------- גיבוי ושחזור ----------
  // פעולה אחת בכל רגע: כל פענוח תופס 128MB זיכרון
  let backupBusy = false;
  const backupGuard = (req: Request, res: Response, fn: () => Promise<unknown>) => guard(req, res, async () => {
    if (backupBusy) return fail(res, 409, 'פעולת גיבוי אחרת מתבצעת כרגע. נסה שוב בעוד רגע.');
    backupBusy = true;
    try { return await fn(); }
    catch (e) {
      if (e instanceof BackupError && e.unreadable) return res.status(409).json({ error: e.message, unreadable: e.unreadable });
      throw e;
    } finally { backupBusy = false; }
  });
  const restoreBody = z.object({ content: z.string().max(MAX_BACKUP_CHARS, 'הקובץ גדול מדי ואינו נראה כמו קובץ גיבוי').optional(), passphrase: z.string().max(200).optional() });
  /** קובץ + סיסמה, או הגיבוי הפנימי כשלא נשלח קובץ */
  const loadBackup = async (req: Request): Promise<BackupData> => {
    const b = restoreBody.parse(req.body);
    if (b.content !== undefined) return decryptBackup(b.content, b.passphrase ?? '');
    const auto = await readAutoBackup(settings!);
    if (!auto) throw new BackupError('לא נמצא גיבוי אוטומטי תקין.');
    return auto;
  };

  app.get('/api/backup/auto', (req, res) => backupGuard(req, res, async () => {
    const auto = await readAutoBackup(settings!);
    res.json({ auto: auto && { exportDate: auto.exportDate, ...summarizeBackup(auto) } });
  }));

  app.post('/api/backup/export', (req, res) => backupGuard(req, res, async () => {
    const b = z.object({ passphrase: z.string().min(MIN_PASSPHRASE, `הסיסמה קצרה מדי (לפחות ${MIN_PASSPHRASE} תווים)`).max(200), skipUnreadable: z.boolean().optional(), lockPassphrase: z.string().max(200).optional() }).parse(req.body);
    // הקובץ מכיל סיסמאות בנק שהדשבורד לא מציג, ולכן דשבורד שנשאר פתוח לא מספיק כדי להוציא אותן
    if (settings!.passphraseMode) {
      if (!b.lockPassphrase) return fail(res, 403, 'הזן את סיסמת הנעילה כדי לשמור גיבוי');
      try { await settings!.verifyPassphrase(b.lockPassphrase); }
      catch (e) { if (e instanceof Error && e.message === 'סיסמה שגויה') return fail(res, 403, 'סיסמת הנעילה שגויה'); throw e; }
    }
    const content = await encryptBackup(buildBackupData(settings!, { skipUnreadable: b.skipUnreadable }), b.passphrase);
    ctx.log('💾 נוצר קובץ גיבוי מוצפן');
    res.json({ fileName: `cashwatch-backup-${todayIn(ctx.config.timezone)}.enc`, content });
  }));

  /** מה יוחלף, בלי לשנות כלום. המשתמש מאשר לפי התשובה */
  app.post('/api/backup/inspect', (req, res) => backupGuard(req, res, async () => {
    const data = await loadBackup(req);
    const file = summarizeBackup(data), current = summarizeCurrent(settings!);
    res.json({ exportDate: data.exportDate, file, current, losesNewer: !!current.to && (!file.to || current.to > file.to) });
  }));

  app.post('/api/backup/restore', (req, res) => backupGuard(req, res, async () => {
    const data = await loadBackup(req);
    // נבדק אחרי הפענוח, ומכאן עד סוף ההחלפה הכול סינכרוני: איסוף לא יכול להתחיל באמצע
    if (isRunning() || hasRunningJob()) return fail(res, 409, 'איסוף נתונים מתבצע כרגע. חכה שיסתיים ונסה שוב. הנתונים לא השתנו.');
    applyBackup(settings!, data);
    ctx.log(`♻️ הנתונים שוחזרו מגיבוי מ-${data.exportDate.slice(0, 10)}`);
    hooks.onScheduleChange?.();
    res.json({ ok: true, ...summarizeBackup(data) });
  }));

  // ---------- מקורות: בנקים וכרטיסים ----------
  const saveSource = (req: Request, res: Response, existingId?: string) => guard(req, res, () => {
    const b = sourceBody.parse(req.body);
    const c = ctx.config;
    const existing = existingId ? [...c.banks, ...c.cards].find((x) => x.id === existingId) : undefined;
    if (existingId && !existing) return fail(res, 404, 'המקור לא נמצא');
    const kind: 'bank' | 'card' = existingId ? (c.banks.some((x) => x.id === existingId) ? 'bank' : 'card') : (b.kind ?? 'bank');
    const provider = existing?.provider ?? b.provider;
    const info = provider ? providerById(provider) : undefined;
    if (!info || info.kind !== kind) throw new Error('ספק לא תקין');

    // פרטי התחברות: ערכים ריקים = להשאיר קיים
    const creds = { ...(existingId ? ctx.secrets.sources[existingId] ?? {} : {}) };
    for (const [k, v] of Object.entries(b.credentials ?? {})) {
      if (!info.fields.some((f) => f.key === k)) throw new Error(`שדה לא מוכר: ${k}`);
      if (v.trim()) creds[k] = v.trim();
    }
    const missing = info.fields.filter((f) => !f.optional && !creds[f.key]).map((f) => f.label);
    if (missing.length) throw new Error(`חסרים פרטי התחברות: ${missing.join(', ')}`);

    let id = existingId;
    if (!id) {
      let n = 1;
      const used = new Set([...c.banks, ...c.cards].map((x) => x.id));
      while (used.has(`${provider}-${n}`)) n++;
      id = `${provider}-${n}`;
    }
    const finalId = id;
    // מעבר לחשבון אחר באותו בנק: הנתונים שנאספו שייכים לחשבון הקודם ואסור לערבב אותם
    const oldBank = c.banks.find((x) => x.id === finalId);
    const switched = !!oldBank && b.accountNumber !== undefined && b.accountNumber !== (oldBank.accountNumber ?? '');
    if (switched && (isRunning() || hasRunningJob())) return fail(res, 409, 'איסוף נתונים מתבצע כרגע. אפשר להחליף חשבון אחרי שיסתיים.');
    // שם ריק → שם ברירת מחדל לפי הספק (עם מספור אם כבר קיים אחד כזה)
    if (!b.label) {
      const base = info.name;
      const names = new Set([...c.banks, ...c.cards].filter((x) => x.id !== finalId).map((x) => x.label));
      let name = base;
      for (let i = 2; names.has(name); i++) name = `${base} ${i}`;
      b.label = name;
    }
    settings!.updateConfig((cfg) => {
      if (kind === 'bank') {
        const row = { id: finalId, provider: provider as never, label: b.label, alertBelow: b.alertBelow ?? 0, overdraftLimit: b.overdraftLimit ?? 0, ...(b.accountNumber !== undefined ? { accountNumber: b.accountNumber || undefined } : {}) };
        const i = cfg.banks.findIndex((x) => x.id === finalId);
        if (i >= 0) cfg.banks[i] = { ...cfg.banks[i]!, ...row }; else cfg.banks.push(row);
      } else {
        if (!b.fundingAccount) throw new Error('בחר מאיזה חשבון בנק יורד החיוב של הכרטיס');
        const row = { id: finalId, provider: provider as never, label: b.label, fundingAccount: b.fundingAccount, cardOverrides: b.cardOverrides ?? {}, billingDay: b.billingDay ?? undefined, chargeMatch: b.chargeMatch || undefined };
        const i = cfg.cards.findIndex((x) => x.id === finalId);
        if (i >= 0) cfg.cards[i] = { ...row, paused: cfg.cards[i]!.paused }; else cfg.cards.push(row);
      }
    });
    settings!.updateSecrets((s) => { s.sources[finalId] = creds; });
    if (switched) {
      const known = ctx.store.getKv(`bank_accounts:${finalId}`);
      ctx.store.deleteSourceData(finalId);
      if (known) ctx.store.setKv(`bank_accounts:${finalId}`, known);
    }
    ctx.store.clearSourceError(finalId);
    res.status(existingId ? 200 : 201).json({ id: finalId, switched });
  });
  app.post('/api/settings/sources', (req, res) => saveSource(req, res));
  app.put('/api/settings/sources/:id', (req, res) => saveSource(req, res, String(req.params.id)));

  app.delete('/api/settings/sources/:id', (req, res) => guard(req, res, () => {
    const id = String(req.params.id);
    const c = ctx.config;
    const isBank = c.banks.some((b) => b.id === id);
    if (!isBank && !c.cards.some((k) => k.id === id)) return fail(res, 404, 'המקור לא נמצא');
    if (isRunning() || hasRunningJob()) return fail(res, 409, 'פעולה אחרת מתבצעת כרגע, נסה שוב בעוד רגע');
    if (isBank) {
      const users = c.cards.filter((k) => k.fundingAccount === id || Object.values(k.cardOverrides).includes(id));
      if (users.length) return fail(res, 409, `אי אפשר למחוק: הכרטיסים הבאים יורדים מהחשבון הזה: ${users.map((k) => k.label).join(', ')}. שנה אותם קודם.`);
      const items = ctx.store.listRecurring().filter((r) => r.accountId === id);
      // המחיקה שלהן דורשת אישור נפרד, ולכן התשובה אומרת כמה יש
      if (items.length && req.body?.withRecurring !== true) return res.status(409).json({ error: `יש ${items.length} הוראות קבועות על החשבון הזה.`, recurring: items.length });
      for (const it of items) ctx.store.deleteRecurring(it.id);
    }
    settings!.updateConfig((cfg) => { cfg.banks = cfg.banks.filter((x) => x.id !== id); cfg.cards = cfg.cards.filter((x) => x.id !== id); });
    settings!.updateSecrets((s) => { delete s.sources[id]; });
    ctx.store.deleteSourceData(id);
    fs.rmSync(profileDir(id), { recursive: true, force: true });
    deleteDiagnostics(ctx.dataDir, id);
    res.json({ ok: true });
  }));

  /** השהיה: המקור לא נאסף אוטומטית, והנתונים שלו נשארים */
  app.put('/api/settings/sources/:id/paused', (req, res) => guard(req, res, () => {
    const id = String(req.params.id);
    const { paused } = z.object({ paused: z.boolean() }).parse(req.body);
    if (![...ctx.config.banks, ...ctx.config.cards].some((x) => x.id === id)) return fail(res, 404, 'המקור לא נמצא');
    settings!.updateConfig((cfg) => { for (const x of [...cfg.banks, ...cfg.cards]) if (x.id === id) x.paused = paused; });
    res.json({ ok: true });
  }));

  // ---------- One Zero: קוד חד-פעמי ב-SMS שמוחלף בטוקן קבוע ----------
  const otp = new Map<string, { verify: (code: string) => Promise<string>; expires: number }>();
  let otpBusy = false;
  const otpGuard = (req: Request, res: Response, fn: (id: string) => Promise<unknown>) => guard(req, res, async () => {
    const id = String(req.params.id);
    if (ctx.config.banks.find((b) => b.id === id)?.provider !== 'oneZero') return fail(res, 404, 'אימות ב-SMS זמין רק ל-One Zero');
    if (!ctx.provider.requestOtp) return fail(res, 400, 'אימות ב-SMS לא נתמך במצב הזה');
    if (otpBusy) return fail(res, 409, 'הבקשה הקודמת עוד בטיפול. נסה שוב בעוד רגע.');
    otpBusy = true;
    try { return await fn(id); } finally { otpBusy = false; }
  });
  app.post('/api/settings/sources/:id/otp', (req, res) => otpGuard(req, res, async (id) => {
    const phone = ctx.secrets.sources[id]?.phoneNumber;
    if (!phone) return fail(res, 400, 'חסר מספר טלפון. מוסיפים אותו ב"עריכה" ושומרים.');
    otp.set(id, { verify: await ctx.provider.requestOtp!(phone), expires: Date.now() + 10 * 60_000 });
    res.json({ ok: true });
  }));
  app.post('/api/settings/sources/:id/otp/verify', (req, res) => otpGuard(req, res, async (id) => {
    const { code } = z.object({ code: z.string().trim().regex(/^\d{4,8}$/, 'ספרות בלבד, כמו בהודעה') }).parse(req.body);
    const pending = otp.get(id);
    if (!pending || pending.expires < Date.now()) { otp.delete(id); return fail(res, 410, 'הקוד פג. שלח קוד חדש.'); }
    const token = await pending.verify(code);
    otp.delete(id);
    settings!.updateSecrets((s) => { s.sources[id] = { ...(s.sources[id] ?? {}), otpLongTermToken: token }; });
    ctx.store.clearSourceError(id);
    res.json({ ok: true });
  }));

  /** צילום המסך האחרון של כישלון איסוף במקור (לאבחון). מקומי בלבד, מאחורי אותה הגנה של הדשבורד */
  app.get('/api/failures/:id', (req, res) => {
    const id = String(req.params.id);
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) return fail(res, 400, 'מזהה לא תקין');
    const status = ctx.store.listSourceStatus().find((x) => x.sourceId === id);
    const screenshot = hasFailureScreenshot(ctx.dataDir, id, status) ? readDiagnostic(ctx.store, ctx.dataDir, id, 'screenshot') : null;
    if (!screenshot) return res.status(404).type('text/plain').send('אין צילום מסך מהניסיון האחרון. הכשל התרחש אחרי הגירוד, או שהדפדפן נסגר לפני שהצליח לשמור צילום.');
    res.type('image/png').send(screenshot);
  });

  // ---------- בדיקת חיבור וכניסה ראשונה (משימות רקע) ----------
  app.get('/api/jobs/:id', (req, res) => {
    const j = jobs.get(String(req.params.id));
    return j ? res.json(j) : fail(res, 404, 'משימה לא נמצאה');
  });

  /** "בדוק חיבור" = אוסף עכשיו נתונים מהמקור ושומר אותם, כך שהדשבורד מתעדכן מיד */
  app.post('/api/settings/sources/:id/test', (req, res) => guard(req, res, () => {
    const id = String(req.params.id);
    const c = ctx.config;
    const src = [...c.banks, ...c.cards].find((x) => x.id === id);
    if (!src) return fail(res, 404, 'המקור לא נמצא');
    if (!ctx.secrets.sources[id]) return fail(res, 400, 'חסרים פרטי התחברות');
    if (isRunning() || hasRunningJob()) return fail(res, 409, 'פעולה אחרת מתבצעת כרגע (בדיקה או ריצה יומית). נסה שוב בעוד רגע.');
    const kind = c.banks.some((b) => b.id === id) ? 'bank' : 'card';
    const job = newJob('test', id);
    void (async () => {
      try {
        const today = todayIn(c.timezone);
        const [r] = await scrapeWithInteractiveRecovery({ config: ctx.config, secrets: ctx.secrets, store: ctx.store, provider: ctx.provider, dataDir: ctx.dataDir, today, log: ctx.log, only: [id], attempts: 2, conflictWaitSeconds: 150, retryOnlyConflicts: true, force: true, ignoreGap: true, progress: (e) => { job.message = e.message; } });
        if (!r?.ok) {
          job.state = 'error';
          job.error = withHint(r?.error ?? 'שגיאה לא ידועה');
        } else {
          const filed = detectAndFile(ctx).length;
          const txns = ctx.store.getTxns(kind, addDays(today, -400)).filter((t) => t.sourceId === id);
          const refs = [...new Set(txns.map((t) => t.accountRef))];
          job.state = 'done';
          job.result = {
            collected: true, newPatterns: filed, balanceMissing: kind === 'bank' && ctx.store.getBalance(id) === null, balanceHints: balanceHints(ctx.store, ctx.dataDir, id),
            accounts: (refs.length ? refs : [id]).map((ref) => {
              const mine = txns.filter((t) => t.accountRef === ref);
              const dates = mine.map((t) => t.date).sort();
              return {
                account: kind === 'bank' ? src.label : `כרטיס ••${ref}`,
                balance: kind === 'bank' ? ctx.store.getBalance(id)?.balance ?? null : null,
                txnCount: mine.length, pending: mine.filter((t) => t.status === 'pending').length, from: dates[0] ?? null, to: dates.at(-1) ?? null,
                latest: [...mine].sort((x, y) => (x.date < y.date ? 1 : -1)).slice(0, 3).map((t) => ({ date: t.date, amount: t.amount, description: t.description.slice(0, 40) })),
              };
            }),
          };
        }
      } catch (e) {
        job.state = 'error';
        job.error = e instanceof Error ? e.message : String(e);
      }
      job.finishedAt = new Date().toISOString();
    })();
    res.status(202).json({ jobId: job.id });
  }));

  /** משיכת היסטוריה ארוכה מכל הבנקים (לזיהוי הוצאות והכנסות שחוזרות) ואז זיהוי */
  app.post('/api/recurring/backfill', (req, res) => guard(req, res, () => {
    const statuses = ctx.store.listSourceStatus();
    const inFailure = (id: string) => { const x = statuses.find((y) => y.sourceId === id); return !!x?.lastError && (!x.lastSuccessAt || (x.lastAttemptAt ?? '') > x.lastSuccessAt); };
    const allBanks = ctx.config.banks.map((b) => b.id);
    const paused = pausedSources(ctx.config);
    const banks = allBanks.filter((id) => !inFailure(id) && !paused.has(id)); // בנק במצב כשל לא מנסים שוב (כדי לא להציף ולא לנעול)
    const skippedBanks = allBanks.filter((id) => !banks.includes(id));
    if (!allBanks.length) return fail(res, 400, 'עוד לא הוגדר חשבון בנק');
    if (!banks.length) return fail(res, 400, 'כל הבנקים מושהים או במצב כשל. הסיבה מופיעה ב"מצב איסוף הנתונים".');
    if (isRunning() || hasRunningJob()) return fail(res, 409, 'פעולה אחרת מתבצעת כרגע. נסה שוב בעוד רגע.');
    const job = newJob('test', 'history');
    void (async () => {
      try {
        const today = todayIn(ctx.config.timezone);
        const results = await scrapeAll({ config: ctx.config, secrets: ctx.secrets, store: ctx.store, provider: ctx.provider, dataDir: ctx.dataDir, today, log: ctx.log, only: banks, attempts: 2, conflictWaitSeconds: 150, retryOnlyConflicts: true, force: true, ignoreGap: true, forceHistory: true, progress: (e) => { job.message = `${e.label}: ${e.message ?? ''}`; } });
        const added = detectAndFile(ctx, true).length;
        const failed = results.filter((r) => !r.ok && !r.skipped);
        job.state = failed.length === results.length ? 'error' : 'done';
        job.result = { added, sources: results.length, failed: failed.length, skipped: skippedBanks.length };
        if (job.state === 'error') job.error = withHint(failed[0]?.error ?? 'האיסוף נכשל');
      } catch (e) {
        job.state = 'error';
        job.error = e instanceof Error ? e.message : String(e);
      }
      job.finishedAt = new Date().toISOString();
    })();
    res.status(202).json({ jobId: job.id });
  }));

  /** הזנת יתרה ידנית לבנק שלא מחזיר יתרה (חד-פעמי; אחר כך מתעדכנת לפי תנועות) */
  app.put('/api/settings/sources/:id/balance', (req, res) => guard(req, res, () => {
    const id = String(req.params.id);
    if (!ctx.config.banks.some((b) => b.id === id)) return fail(res, 404, 'חשבון בנק לא נמצא');
    const amount = z.object({ amount: z.number().min(-100_000_000).max(100_000_000) }).parse(req.body).amount;
    ctx.store.setAnchor(id, amount, todayIn(ctx.config.timezone));
    res.json({ ok: true });
  }));

  app.post('/api/settings/sources/:id/browser-login', (req, res) => guard(req, res, () => {
    const id = String(req.params.id);
    const src = [...ctx.config.banks, ...ctx.config.cards].find((x) => x.id === id);
    if (!src) return fail(res, 404, 'המקור לא נמצא');
    if (!ctx.provider.interactiveLogin) return fail(res, 400, 'כניסה ידנית לא נתמכת במצב הזה');
    if (isRunning() || hasRunningJob()) return fail(res, 409, 'פעולה אחרת מתבצעת כרגע. נסה שוב בעוד רגע.');
    const job = newJob('login', id);
    job.message = 'פותח חלון דפדפן…';
    const failedUrl = ctx.store.getKv(`failure_url:${id}`) || undefined;
    void ctx.provider.interactiveLogin({ provider: src.provider, profileDir: profileDir(id), url: failedUrl, onOpen: () => { job.message = failedUrl ? 'נפתח דף הכשל האחרון. השלם את האימות/הכניסה ואז סגור את החלון.' : 'החלון נפתח במחשב. התחבר, ואחרי שנכנסת לחשבון – סגור את החלון.'; } })
      .then(async () => {
        job.message = 'החלון נסגר. אוסף נתונים בפרופיל המעודכן…';
        const today = todayIn(ctx.config.timezone);
        const [result] = await scrapeAll({ config: ctx.config, secrets: ctx.secrets, store: ctx.store, provider: ctx.provider, dataDir: ctx.dataDir, today, log: ctx.log, only: [id], attempts: 1, force: true, ignoreGap: true });
        if (!result?.ok) throw new Error(withHint(result?.error ?? 'האיסוף נכשל לאחר הכניסה'));
        const newPatterns = detectAndFile(ctx).length;
        job.state = 'done';
        job.result = { collected: true, newPatterns };
        job.message = `ההתחברות אומתה ונאספו ${result.txnCount ?? 0} תנועות.`;
      })
      .catch((e: unknown) => { job.state = 'error'; job.error = e instanceof BrowserLaunchError ? withHint(`${e.type}: ${e.message}`) : e instanceof Error ? e.message : String(e); })
      .finally(() => { job.finishedAt = new Date().toISOString(); });
    res.status(202).json({ jobId: job.id });
  }));

  app.post('/api/alerts/:key/ignore', (req, res) => guard(req, res, () => {
    const key = String(req.params.key);
    const finding = computeAnalysis(ctx).findings.find((item) => item.key === key);
    if (!finding) return fail(res, 404, 'ההתרעה כבר אינה פעילה');
    ctx.store.upsertAlert(finding, new Date().toISOString(), false);
    if (!ctx.store.ignoreAlert(key)) return fail(res, 404, 'ההתרעה כבר אינה פעילה');
    res.json({ ok: true });
  }));

  app.delete('/api/alerts/:key/ignore', (req, res) => guard(req, res, () => {
    if (!ctx.store.unignoreAlert(String(req.params.key))) return fail(res, 404, 'ההתראה כבר אינה פעילה');
    res.json({ ok: true });
  }));
  /** התראות שנסגרו, מהחדשה לישנה */
  app.get('/api/alerts/history', (_req, res) => {
    res.json({ alerts: ctx.store.listAlerts(false).filter((a) => a.resolvedAt).map((a) => ({ key: a.key, severity: a.severity, title: a.title, firstSeen: a.firstSeen, resolvedAt: a.resolvedAt })) });
  });

  /** סוף היומן, לאבחון תקלות. הסודות כבר מוסתרים בכתיבה, ושוב כאן למקרה שהשתנו מאז */
  app.get('/api/log', (_req, res) => {
    const file = path.join(ctx.dataDir, 'cashwatch.log');
    let text = '';
    if (fs.existsSync(file)) {
      const fd = fs.openSync(file, 'r');
      try {
        const size = fs.fstatSync(fd).size, n = Math.min(size, 200_000), buf = Buffer.alloc(n);
        fs.readSync(fd, buf, 0, n, size - n);
        text = buf.toString('utf8');
        if (n < size) text = text.slice(text.indexOf('\n') + 1); // שורה ראשונה חתוכה
      } finally { fs.closeSync(fd); }
    }
    res.json({ lines: redact(text, secretValues(ctx.secrets)).split('\n').filter(Boolean).slice(-1000) });
  });

  // ---------- הגדרות כלליות והתראות ----------
  app.put('/api/settings/general', (req, res) => guard(req, res, () => {
    const b = generalBody.parse(req.body);
    settings!.updateConfig((c) => {
      if (b.schedule?.mode) c.schedule.mode = b.schedule.mode;
      if (b.schedule?.times) c.schedule.times = [...new Set(b.schedule.times)].sort();
      if (b.horizonDays) c.horizonDays = b.horizonDays;
      if (b.alerts) c.alerts = b.alerts;
      if (b.timezone) c.timezone = b.timezone;
      if (b.publicUrl !== undefined) c.dashboard.publicUrl = b.publicUrl || undefined;
      if (b.autoDetect !== undefined) c.recurring.autoDetect = b.autoDetect;
      if (b.historyDays) c.scraping.historyDays = b.historyDays;
      if (b.autoLockMinutes !== undefined) c.security.autoLockMinutes = b.autoLockMinutes;
    });
    hooks.onScheduleChange?.();
    res.json({ ok: true });
  }));

  // ---------- אבטחה: נעילה בסיסמה ----------
  app.post('/api/settings/security/passphrase', (req, res) => guard(req, res, async () => {
    const b = z.object({ passphrase: z.string().min(MIN_PASSPHRASE, `הסיסמה קצרה מדי (לפחות ${MIN_PASSPHRASE} תווים)`).max(200) }).parse(req.body);
    if (settings!.passphraseMode) throw new Error('הנעילה בסיסמה כבר פעילה');
    await settings!.enablePassphrase(b.passphrase);
    res.json({ ok: true });
  }));
  app.delete('/api/settings/security/passphrase', (req, res) => guard(req, res, async () => {
    const b = z.object({ passphrase: z.string().max(200) }).parse(req.body);
    await settings!.disablePassphrase(b.passphrase);
    res.json({ ok: true });
  }));

  // ---------- API ואינטגרציות ----------
  // הטוקן מוצג פעם אחת בלבד (נשמר רק גיבוב). יצירה מחדש מבטלת את הקודם.
  app.post('/api/settings/api/token', (req, res) => guard(req, res, () => { res.json({ token: createApiToken(ctx.store) }); }));
  app.delete('/api/settings/api/token', (req, res) => guard(req, res, () => { revokeApiToken(ctx.store); res.json({ ok: true }); }));
  app.put('/api/settings/api', (req, res) => guard(req, res, async () => {
    await verifySensitiveChange(req.body?.lockPassphrase);
    const b = z.object({ webhookUrl: z.string().trim().max(500).optional(), webhookSecret: z.string().max(200).nullable().optional(), healthcheckUrl: z.string().trim().max(500).optional(), headless: z.boolean().optional(), allowLan: z.boolean().optional(), allowedHosts: z.array(z.string().trim()).max(20).optional() }).parse(req.body);
    const problem = b.webhookUrl ? targetProblem(b.webhookUrl, b.allowLan ?? ctx.config.integrations.allowLan) : null;
    if (problem) throw new Error(`כתובת ה-Webhook: ${problem}`);
    const pingProblem = b.healthcheckUrl ? targetProblem(b.healthcheckUrl, b.allowLan ?? ctx.config.integrations.allowLan) : null;
    if (pingProblem) throw new Error(`כתובת הניטור: ${pingProblem}`);
    settings!.updateConfig((c) => {
      if (b.healthcheckUrl !== undefined) c.healthcheckUrl = b.healthcheckUrl || undefined;
      if (b.webhookUrl !== undefined) c.integrations.webhookUrl = b.webhookUrl;
      if (b.allowLan !== undefined) c.integrations.allowLan = b.allowLan;
      if (b.allowedHosts) c.dashboard.allowedHosts = b.allowedHosts.filter(Boolean);
      if (b.headless !== undefined) c.dashboard.headless = b.headless;
    });
    if (b.webhookSecret !== undefined) settings!.updateSecrets((sc) => { if (b.webhookSecret) sc.webhookSecret = b.webhookSecret; else delete sc.webhookSecret; });
    res.json({ ok: true, restartNeeded: b.headless !== undefined });
  }));
  app.post('/api/settings/api/webhook-test', (req, res) => guard(req, res, async () => {
    const url = ctx.config.integrations.webhookUrl;
    if (!url) return fail(res, 400, 'עוד לא הוגדרה כתובת Webhook');
    res.json(await sendWebhook(url, ctx.secrets.webhookSecret, 'test', { message: 'הודעת בדיקה מ-CashWatch' }, ctx.config.integrations.allowLan));
  }));

  app.put('/api/settings/notifications', (req, res) => guard(req, res, async () => {
    if (req.body?.email) await verifySensitiveChange(req.body?.lockPassphrase);
    const b = notifBody.parse(req.body);
    settings!.updateConfig((c) => {
      const n = c.notifications;
      if (b.email) {
        const e = b.email;
        const preset = presetFor(e.address);
        const host = e.host?.trim() || preset?.host || '';
        if (e.enabled && (!e.address.includes('@') || !host)) throw new Error('הכנס כתובת מייל תקינה. אם זה לא Gmail/Yahoo/iCloud – פתח "הגדרות מתקדמות" והכנס שרת SMTP.');
        n.email = {
          enabled: e.enabled, host, port: e.port ?? preset?.port ?? 587, secure: e.secure ?? preset?.secure ?? false, user: e.address,
          from: e.from?.trim() || e.address, to: e.to?.trim() ? e.to.split(/[,;\s]+/).filter(Boolean) : [e.address],
        };
      }
      if (b.whatsapp) n.whatsapp = { enabled: b.whatsapp.enabled, to: '' };
      if (b.desktop) n.desktop = { enabled: b.desktop.enabled };
    });
    settings!.updateSecrets((s) => {
      if (b.email?.password) s.smtpPassword = b.email.password;
      if (b.whatsapp?.apiKey) s.pingwa = { apiKey: b.whatsapp.apiKey };
    });
    res.json({ ok: true });
  }));

  /** ניתוק ערוץ: מכבה ומוחק מהמחשב את הפרטים השמורים שלו */
  app.delete('/api/settings/notifications/:channel', (req, res) => guard(req, res, async () => {
    const ch = req.params.channel;
    if (ch !== 'email' && ch !== 'whatsapp') return fail(res, 400, 'ערוץ לא מוכר');
    if (ch === 'email') await verifySensitiveChange(req.body?.lockPassphrase);
    settings!.updateConfig((c) => {
      if (ch === 'email') c.notifications.email = { enabled: false, host: '', port: 587, secure: false, user: '', from: '', to: [] };
      else c.notifications.whatsapp = { enabled: false, to: '' };
    });
    settings!.updateSecrets((s) => { if (ch === 'email') delete s.smtpPassword; else delete s.pingwa; });
    res.json({ ok: true });
  }));

  app.post('/api/settings/notifications/test', async (req, res) => {
    if (!settings) return fail(res, 400, 'ההגדרות במצב הזה הן לקריאה בלבד');
    const type = String(req.body?.channel) as ChannelType;
    if (!['desktop', 'email', 'whatsapp'].includes(type)) return fail(res, 400, 'ערוץ לא מוכר');
    const ch = buildChannel(type, ctx.config, ctx.secrets, true);
    if (!ch) return fail(res, 400, 'חסרים פרטים בערוץ הזה (מלא את כל השדות ושמור)');
    const sample = req.body?.sample === 'overdraft';
    const msg = buildAlertMessage([sample
      ? { severity: 'critical', title: 'דוגמה: צפויה חריגה בחשבון', body: 'זו התראה לדוגמה, בלי קשר למצב החשבון האמיתי שלך. כך תיראה התראה כשחשבון צפוי לרדת מתחת לסף: "צפוי לרדת מתחת ל-₪0 בתאריך 15/12 (בעוד 6 ימים)".' }
      : { severity: 'info', title: 'הודעת בדיקה מ-CashWatch', body: 'אם קיבלת את זה – ההתראות עובדות ✅' }], ctx.config.dashboard.publicUrl);
    const today = todayIn(ctx.config.timezone, new Date());
    const r = await dispatchWithWhatsAppDailyCap([ch], msg, today, () => ctx.store.getKv('pingwa_last_send_day'), (day) => ctx.store.setKv('pingwa_last_send_day', day),
      () => { try { return (JSON.parse(ctx.store.getKv('pingwa_send_history') ?? '[]') as number[]).filter((at) => at > Date.now() - 30 * 86_400_000).length; } catch { return 0; } },
      () => { let history: number[] = []; try { history = JSON.parse(ctx.store.getKv('pingwa_send_history') ?? '[]') as number[]; } catch { /* מתחילים היסטוריה תקינה */ } ctx.store.setKv('pingwa_send_history', JSON.stringify([...history.filter((at) => at > Date.now() - 30 * 86_400_000), Date.now()])); });
    if (r.failed.length) return res.json({ ok: false, error: r.failed[0]!.error });
    res.json({ ok: true });
  });
}
