import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, scrypt, scryptSync, type ScryptOptions } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * הגנת המפתח. ב-Windows המפתח עטוף ב-DPAPI (קשור למשתמש ה-Windows הנוכחי): קובץ data/.keyfile.dpapi לא ניתן
 * לפענוח במחשב אחר או במשתמש אחר, גם אם מעתיקים את תיקיית ה-data כולה (גיבוי, זיפ שנשלח בטעות, גניבת קבצים).
 * בשאר המערכות (Mac/Linux/Docker) המפתח נשמר בקובץ data/.keyfile בהרשאות 600, או נגזר מ-CASHWATCH_MASTER_KEY.
 * מגבלה: קוד זדוני שרץ תחת אותו משתמש Windows יכול לבקש מ-DPAPI לפענח – ממנו אי אפשר להגן בתוכנה מקומית.
 */
export interface KeyDeps {
  platform: NodeJS.Platform;
  protect: (raw: Buffer) => Buffer;
  unprotect: (blob: Buffer) => Buffer;
}

const DPAPI_ENTROPY = 'cashwatch-v1';

function runPowerShell(script: string, input: string): string {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { input, encoding: 'utf8', timeout: 30_000, windowsHide: true });
  if (r.error || r.status !== 0) throw new Error(`DPAPI נכשל: ${(r.error?.message ?? r.stderr ?? '').toString().trim().slice(0, 200)}`);
  return r.stdout.trim();
}
const PS_HEAD = `Add-Type -AssemblyName System.Security; $e=[Text.Encoding]::UTF8.GetBytes('${DPAPI_ENTROPY}'); $b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); `;
const windowsDeps: KeyDeps = {
  platform: 'win32',
  protect: (raw) => Buffer.from(runPowerShell(`${PS_HEAD}[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($b,$e,'CurrentUser')))`, raw.toString('base64')), 'base64'),
  unprotect: (blob) => Buffer.from(runPowerShell(`${PS_HEAD}[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($b,$e,'CurrentUser')))`, blob.toString('base64')), 'base64'),
};

const keyCache = new Map<string, Buffer>();

/** מוחק קובץ רגיש: דורס בתוכן אקראי ואז מוחק (על SSD אין ערובה מלאה, אבל זה עדיף על מחיקה רגילה) */
export function shredFile(file: string): void {
  try {
    const size = fs.statSync(file).size;
    fs.writeFileSync(file, randomBytes(Math.max(size, 64)));
  } catch { /* ממשיכים למחיקה */ }
  fs.unlinkSync(file);
}

/** כתיבה אטומית: קובץ זמני, סנכרון לדיסק והחלפה. קריסה באמצע משאירה את הקובץ הקודם שלם */
export function writeFileAtomic(file: string, data: string | Uint8Array, mode = 0o600): void {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'w', mode);
    try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* הקובץ הזמני אולי לא נוצר */ }
    throw e;
  }
}

/** האם יש מפתח שמור (בכל צורה), בלי לטעון אותו */
export function hasStoredKey(dataDir: string): boolean {
  return !!process.env.CASHWATCH_MASTER_KEY || ['.keyfile', '.keyfile.dpapi', PASS_FILE].some((f) => fs.existsSync(path.join(dataDir, f)));
}

export function loadOrCreateKey(dataDir: string, deps?: Partial<KeyDeps>): Buffer {
  const env = process.env.CASHWATCH_MASTER_KEY;
  if (env) return scryptSync(env, 'cashwatch-v1', 32);
  const platform = deps?.platform ?? process.platform;
  const useDpapi = platform === 'win32' && process.env.CASHWATCH_NO_DPAPI !== '1';
  const d: KeyDeps = { ...windowsDeps, ...deps, platform };
  const cacheKey = `${path.resolve(dataDir)}|${useDpapi}`;
  if (!deps && keyCache.has(cacheKey)) return keyCache.get(cacheKey)!;
  const done = (k: Buffer) => { if (!deps) keyCache.set(cacheKey, k); return k; };

  const plain = path.join(dataDir, '.keyfile');
  const wrapped = path.join(dataDir, '.keyfile.dpapi');
  fs.mkdirSync(dataDir, { recursive: true });

  if (useDpapi) {
    if (fs.existsSync(wrapped)) {
      try {
        const k = d.unprotect(Buffer.from(fs.readFileSync(wrapped, 'utf8').trim(), 'base64'));
        if (k.length !== 32) throw new Error('אורך מפתח לא תקין');
        // אם נשאר קובץ גלוי (למשל קריסה באמצע מעבר קודם) והוא זהה למפתח העטוף – מוחקים אותו
        try { if (fs.existsSync(plain) && Buffer.from(fs.readFileSync(plain, 'utf8').trim(), 'hex').equals(k)) shredFile(plain); } catch { /* לא קריטי */ }
        return done(k);
      } catch (e) {
        throw new Error(`לא ניתן לפענח את מפתח ההצפנה (${wrapped}). כנראה שתיקיית data הועתקה ממחשב או ממשתמש Windows אחר. הנתונים והסיסמאות השמורים לא ניתנים לפענוח כאן. חזור למחשב ולמשתמש המקוריים, או העבר את תיקיית data למקום אחר כדי להתחיל מחדש. ${e instanceof Error ? e.message : e}`);
      }
    }
    // מעבר: מפתח ישן בקובץ רגיל -> עטיפה ב-DPAPI, אימות, ומחיקה מאובטחת של הקובץ הרגיל
    try {
      let key: Buffer;
      const hadPlain = fs.existsSync(plain);
      if (hadPlain) {
        key = Buffer.from(fs.readFileSync(plain, 'utf8').trim(), 'hex');
        if (key.length !== 32) throw new Error(`קובץ המפתח ${plain} פגום`);
      } else key = randomBytes(32);
      const blob = d.protect(key);
      if (!d.unprotect(blob).equals(key)) throw new Error('אימות עטיפת המפתח נכשל');
      writeFileAtomic(wrapped, blob.toString('base64'));
      if (hadPlain) shredFile(plain);
      return done(key);
    } catch (e) {
      // אם PowerShell/DPAPI לא זמינים – לא מפילים את המערכת: חוזרים לקובץ מפתח רגיל (פחות מוגן) ומזהירים
      console.warn(`⚠️ לא הצלחתי להגן על מפתח ההצפנה עם Windows (${e instanceof Error ? e.message : e}). המפתח נשמר בקובץ רגיל.`);
      try { fs.rmSync(wrapped, { force: true }); } catch { /* ignore */ }
    }
  }

  if (fs.existsSync(plain)) {
    const k = Buffer.from(fs.readFileSync(plain, 'utf8').trim(), 'hex');
    if (k.length === 32) return done(k);
    throw new Error(`קובץ המפתח ${plain} פגום`);
  }
  const key = randomBytes(32);
  writeFileAtomic(plain, key.toString('hex'));
  return done(key);
}

export function encrypt(key: Buffer, plaintext: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return `v1.${Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64')}`;
}

export function decrypt(key: Buffer, token: string): string {
  if (!token.startsWith('v1.')) throw new Error('פורמט הצפנה לא מוכר');
  const raw = Buffer.from(token.slice(3), 'base64');
  const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12), { authTagLength: 16 });
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}

// ---------------------------------------------------------------- נעילה בסיסמה (אופציונלי)
// במצב הזה מפתח ההצפנה לא נשמר ברמת המחשב בכלל: הוא עטוף בסיסמה שרק המשתמש יודע (scrypt + AES-256-GCM).
// מי שמוצא את המחשב לא יכול לפענח את פרטי ההתחברות גם אם נכנס ל-Windows. המחיר: אחרי כל הפעלת מחשב צריך להזין את
// הסיסמה פעם אחת בדשבורד, ועד אז לא נעשות כניסות לבנקים.
const PASS_FILE = '.keyfile.pass';
/** OWASP: N=2^17, r=8, p=1. maxmem חייב להיות גדול מ-128*N*r (128MB בדיוק נכשל) */
const SCRYPT = { N: 2 ** 17, r: 8, p: 1 };
const MAXMEM = 256 * 1024 * 1024;
export const MIN_PASSPHRASE = 12;

const deriveKek = (passphrase: string, salt: Buffer, o: { N: number; r: number; p: number }) => new Promise<Buffer>((resolve, reject) => {
  const opts: ScryptOptions = { N: o.N, r: o.r, p: o.p, maxmem: MAXMEM };
  scrypt(passphrase.normalize('NFKC'), salt, 32, opts, (e, k) => (e ? reject(e) : resolve(k)));
});

export const passFilePath = (dataDir: string): string => path.join(dataDir, PASS_FILE);
export const isPassphraseMode = (dataDir: string): boolean => fs.existsSync(passFilePath(dataDir));

export async function wrapWithPassphrase(key: Buffer, passphrase: string, cost = SCRYPT): Promise<string> {
  const salt = randomBytes(16);
  const kek = await deriveKek(passphrase, salt, cost);
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', kek, iv);
  const enc = Buffer.concat([c.update(key), c.final()]);
  kek.fill(0);
  return JSON.stringify({ v: 1, kdf: 'scrypt', ...cost, salt: salt.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: enc.toString('base64') });
}

interface PassFile { N: number; r: number; p: number; salt: string; iv: string; tag: string; data: string }
function parsePassFile(json: string): PassFile {
  let f: PassFile | null = null;
  try { f = JSON.parse(json) as PassFile; } catch { /* מטופל למטה */ }
  // הפרמטרים מגיעים מקובץ: ערך קיצוני היה תוקע את השרת או חורג מהזיכרון
  const ok = f && [2 ** 14, 2 ** 15, 2 ** 16, 2 ** 17].includes(f.N) && f.r === 8 && f.p === 1 && [f.salt, f.iv, f.tag, f.data].every((x) => typeof x === 'string');
  if (!ok) throw new Error('קובץ הנעילה פגום. שחזר את .keyfile.pass מגיבוי.');
  return f!;
}
export const needsStrongerWrap = (json: string): boolean => parsePassFile(json).N < SCRYPT.N;

/** מפענח את המפתח הראשי. זורק "סיסמה שגויה" אם הסיסמה לא נכונה */
export async function unwrapWithPassphrase(json: string, passphrase: string): Promise<Buffer> {
  const f = parsePassFile(json);
  const kek = await deriveKek(passphrase, Buffer.from(f.salt, 'base64'), f);
  try {
    const d = createDecipheriv('aes-256-gcm', kek, Buffer.from(f.iv, 'base64'), { authTagLength: 16 });
    d.setAuthTag(Buffer.from(f.tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(f.data, 'base64')), d.final()]);
  } catch {
    throw new Error('סיסמה שגויה');
  } finally { kek.fill(0); }
}

/** טעינת המפתח, או null אם המערכת נעולה בסיסמה (ואז צריך unlock) */
export function loadKeyUnlessLocked(dataDir: string): Buffer | null {
  if (process.env.CASHWATCH_MASTER_KEY) return loadOrCreateKey(dataDir);
  return isPassphraseMode(dataDir) ? null : loadOrCreateKey(dataDir);
}

/** שומר מפתח בהגנת המחשב (DPAPI ב-Windows / קובץ בהרשאות 600) – בביטול הנעילה בסיסמה */
export function storeKeyMachineProtected(dataDir: string, key: Buffer, deps?: Partial<KeyDeps>): void {
  const platform = deps?.platform ?? process.platform;
  const useDpapi = platform === 'win32' && process.env.CASHWATCH_NO_DPAPI !== '1';
  const d: KeyDeps = { ...windowsDeps, ...deps, platform };
  fs.mkdirSync(dataDir, { recursive: true });
  const plain = path.join(dataDir, '.keyfile');
  const wrapped = path.join(dataDir, '.keyfile.dpapi');
  if (useDpapi) {
    try {
      const blob = d.protect(key);
      if (!d.unprotect(blob).equals(key)) throw new Error('אימות עטיפת המפתח נכשל');
      writeFileAtomic(wrapped, blob.toString('base64'));
      return;
    } catch (e) { console.warn(`⚠️ לא הצלחתי להגן על המפתח עם Windows (${e instanceof Error ? e.message : e}). נשמר בקובץ רגיל.`); }
  }
  writeFileAtomic(plain, key.toString('hex'));
}

// ---------------------------------------------------------------- הצפנת הנתונים הפיננסיים
/** בית גרסה ומזהה מפתח בתחילת כל ערך מאפשרים להחליף פורמט או מפתח בעתיד בלי לשבור נתונים קיימים */
const SEAL_VERSION = 1;
const KEY_ID = 1;

/**
 * מצפין ערכים במפתח שנגזר מהמפתח הראשי. מבנה: [גרסה][מזהה מפתח][IV 12][tag 16][תוכן].
 * ההקשר (טבלה, מזהה שורה ושדות גלויים) נכנס ל-AAD, ולכן ערך שהועבר לשורה אחרת לא ייפתח.
 */
export class Vault {
  private readonly key: Buffer;
  private readonly macKey: Buffer;
  constructor(master: Buffer) {
    const derive = (info: string) => Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), info, 32));
    this.key = derive('cashwatch/data/v1');
    this.macKey = derive('cashwatch/ids/v1');
  }
  private aad(context: string): Buffer { return Buffer.concat([Buffer.from([SEAL_VERSION, KEY_ID]), Buffer.from(context, 'utf8')]); }

  seal(context: string, data: string | Uint8Array): Buffer {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv, { authTagLength: 16 });
    c.setAAD(this.aad(context));
    const enc = Buffer.concat([typeof data === 'string' ? c.update(data, 'utf8') : c.update(data), c.final()]);
    return Buffer.concat([Buffer.from([SEAL_VERSION, KEY_ID]), iv, c.getAuthTag(), enc]);
  }

  open(context: string, sealed: Uint8Array): Buffer {
    const b = Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength);
    if (b.length < 30) throw new Error('ערך מוצפן קצר מדי');
    if (b[0] !== SEAL_VERSION || b[1] !== KEY_ID) throw new Error(`גרסת הצפנה לא מוכרת (${b[0]}/${b[1]}). ייתכן שהנתונים נשמרו בגרסה חדשה יותר של CashWatch.`);
    const d = createDecipheriv('aes-256-gcm', this.key, b.subarray(2, 14), { authTagLength: 16 });
    d.setAAD(this.aad(context));
    d.setAuthTag(b.subarray(14, 30));
    return Buffer.concat([d.update(b.subarray(30)), d.final()]);
  }

  /** מזהה יציב שלא ניתן לנחש ממנו את התוכן בלי המפתח */
  mac(text: string): string { return createHmac('sha256', this.macKey).update(text).digest('hex'); }
  destroy(): void { this.key.fill(0); this.macKey.fill(0); }
}
