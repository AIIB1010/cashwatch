import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { z } from 'zod';
import { configSchema, secretsSchema } from './config.ts';
import { MIN_PASSPHRASE, unwrapWithPassphrase, Vault, wrapWithPassphrase } from './crypto.ts';
import type { Settings } from './settings.ts';
import { APP_VERSION } from './version.ts';

/**
 * גיבוי מלא לקובץ מוצפן בסיסמה, וגיבוי פנימי יומי. הקובץ מכיל גם את פרטי ההתחברות לבנקים, ולכן הסיסמה ארוכה.
 * מבנה הקובץ: מפתח אקראי עטוף בסיסמה (scrypt), והנתונים דחוסים ומוצפנים במפתח הזה (AES-256-GCM).
 */
const FORMAT = 'cashwatch-backup';
const VERSION = 1;
const CONTEXT = `${FORMAT}:v${VERSION}`;
export const MAX_BACKUP_CHARS = 20 * 1024 * 1024;
const MAX_UNPACKED = 300 * 1024 * 1024;
export const AUTO_BACKUP_NAME = 'cashwatch-auto-backup.enc';
const DAY_MS = 24 * 60 * 60 * 1000;
/** מספיק לגלות תקלה ולשחזר, בלי לשמור נתונים מחוקים לתמיד */
const KEEP_WHEN_EMPTY_MS = 7 * DAY_MS;

const zip = promisify(gzip);
const unzip = promisify(gunzip);

export class BackupError extends Error {
  constructor(message: string, readonly unreadable = 0) { super(message); }
}
const NOT_BACKUP = 'זה לא קובץ גיבוי תקין של CashWatch. בחר קובץ אחר.';
const NEWER = 'הגיבוי נוצר בגרסה חדשה יותר של CashWatch. עדכן את התוכנה ונסה שוב.';

const cell = z.union([z.string(), z.number(), z.null()]);
const dataSchema = z.object({
  version: z.number().int().positive(),
  appVersion: z.string(),
  exportDate: z.iso.datetime(),
  config: configSchema,
  secrets: secretsSchema,
  tables: z.record(z.string(), z.array(z.record(z.string(), cell))),
  kv: z.record(z.string(), z.string()),
});
export type BackupData = z.infer<typeof dataSchema>;

export interface BackupSummary { sources: number; txns: number; from: string | null; to: string | null; recurring: number }

export function summarizeBackup(d: BackupData): BackupSummary {
  let from: string | null = null, to: string | null = null;
  for (const t of d.tables.txns ?? []) {
    const date = String(t.date);
    if (!from || date < from) from = date;
    if (!to || date > to) to = date;
  }
  return { sources: d.config.banks.length + d.config.cards.length, txns: d.tables.txns?.length ?? 0, from, to, recurring: d.tables.recurring?.length ?? 0 };
}
export const summarizeCurrent = (s: Settings): BackupSummary => ({ sources: s.config.banks.length + s.config.cards.length, ...s.store.counts() });

/** רשומה שלא נקראה עוצרת את הגיבוי: גיבוי חסר בשקט גרוע מגיבוי שנכשל */
export function buildBackupData(settings: Settings, opts: { skipUnreadable?: boolean; now?: Date } = {}): BackupData {
  const { tables, kv, unreadable } = settings.store.dump();
  if (unreadable && !opts.skipUnreadable) throw new BackupError(`${unreadable} רשומות לא נקראו, ולכן לא נוצר גיבוי מלא.`, unreadable);
  // הלוך ושוב דרך JSON, כדי שהסכימה תבדוק בדיוק את מה שייכתב
  const data = parseData(JSON.stringify({ version: VERSION, appVersion: APP_VERSION, exportDate: (opts.now ?? new Date()).toISOString(), ...settings.exportable(), tables, kv }));
  settings.store.checkDump(data.tables);
  return data;
}

function parseData(json: string): BackupData {
  let raw: unknown;
  try { raw = JSON.parse(json); } catch { throw new BackupError(NOT_BACKUP); }
  if (Number((raw as { version?: unknown } | null)?.version) > VERSION) throw new BackupError(NEWER);
  const r = dataSchema.safeParse(raw);
  if (!r.success) throw new BackupError(`קובץ הגיבוי לא תקין: ${r.error.issues.length} שדות פגומים (${r.error.issues[0]!.path.join('.').slice(0, 80)}).`);
  return r.data;
}

export async function encryptBackup(data: BackupData, passphrase: string): Promise<string> {
  if (passphrase.length < MIN_PASSPHRASE) throw new BackupError(`הסיסמה קצרה מדי (לפחות ${MIN_PASSPHRASE} תווים)`);
  const key = randomBytes(32);
  const vault = new Vault(key);
  try {
    const json = JSON.stringify(data);
    const content = JSON.stringify({ format: FORMAT, version: VERSION, key: JSON.parse(await wrapWithPassphrase(key, passphrase)) as unknown, data: vault.seal(CONTEXT, await zip(json)).toString('base64') });
    if (content.length > MAX_BACKUP_CHARS) throw new BackupError('הנתונים גדולים מדי לקובץ גיבוי אחד.');
    // הקובץ נבדק לפני שהמשתמש סומך עליו
    if (JSON.stringify(await decryptBackup(content, passphrase)) !== json) throw new BackupError('אימות קובץ הגיבוי נכשל. נסה שוב.');
    return content;
  } finally { vault.destroy(); key.fill(0); }
}

export async function decryptBackup(content: string, passphrase: string): Promise<BackupData> {
  if (content.length > MAX_BACKUP_CHARS) throw new BackupError(NOT_BACKUP);
  let file: { format?: unknown; version?: unknown; key?: unknown; data?: unknown } | null;
  try { file = JSON.parse(content.trim().replace(/^\uFEFF/, '')) as typeof file; } catch { throw new BackupError(NOT_BACKUP); }
  if (file?.format !== FORMAT || typeof file.data !== 'string' || typeof file.key !== 'object') throw new BackupError(NOT_BACKUP);
  if (Number(file.version) > VERSION) throw new BackupError(NEWER);
  let key: Buffer;
  try { key = await unwrapWithPassphrase(JSON.stringify(file.key), passphrase); }
  catch (e) { throw new BackupError(e instanceof Error && e.message === 'סיסמה שגויה' ? 'הסיסמה שגויה, או שהקובץ פגום. בדוק את הסיסמה ונסה שוב.' : NOT_BACKUP); }
  const vault = new Vault(key);
  try { return parseData(await unpack(vault.open(CONTEXT, Buffer.from(file.data, 'base64')))); }
  catch (e) { throw e instanceof BackupError ? e : new BackupError('קובץ הגיבוי פגום ולא ניתן לפענוח. נסה עותק אחר של הקובץ.'); }
  finally { vault.destroy(); key.fill(0); }
}
const unpack = async (packed: Buffer): Promise<string> => (await unzip(packed, { maxOutputLength: MAX_UNPACKED })).toString('utf8');

/** מחליף את כל הנתונים בטרנזקציה אחת. נזרק רק אם שום דבר לא השתנה */
export function applyBackup(settings: Settings, data: BackupData): void {
  try { settings.restore(data); }
  catch (e) { throw new BackupError(`השחזור נכשל, והנתונים הקיימים לא השתנו: ${e instanceof Error ? e.message : e}`); }
}

// ---------------------------------------------------------------- גיבוי פנימי יומי
const autoFile = (settings: Settings) => path.join(settings.dataDir, AUTO_BACKUP_NAME);

/** null אם אין גיבוי פנימי, או שהוא לא ניתן לקריאה במפתח הנוכחי */
export async function readAutoBackup(settings: Settings): Promise<BackupData | null> {
  try { return parseData(await unpack(settings.store.openFile(autoFile(settings)))); } catch { return null; }
}

/** פעם ביממה. כשל לא מפריע לתוכנה, והגיבוי הקודם נשאר */
export async function autoBackup(settings: Settings, log: (m: string) => void, now = Date.now()): Promise<boolean> {
  try {
    const file = autoFile(settings);
    const age = fs.existsSync(file) ? now - fs.statSync(file).mtimeMs : Infinity;
    if (age >= 0 && age < DAY_MS) return false;
    const current = summarizeCurrent(settings);
    if (!current.txns && !current.sources) {
      // מסד שהתרוקן פתאום לא דורס מיד את הגיבוי; מחיקה מכוונת מתעדכנת אחרי שבוע
      if (age === Infinity || age < KEEP_WHEN_EMPTY_MS) return false;
    }
    settings.store.sealFile(file, await zip(JSON.stringify(buildBackupData(settings, { now: new Date(now) }))));
    return true;
  } catch (e) {
    log(`⚠️ הגיבוי האוטומטי נכשל, והגיבוי הקודם נשאר: ${e instanceof Error ? e.message : e}`);
    return false;
  }
}
