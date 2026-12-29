import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { configSchema, secretsSchema, type Config, type Secrets } from './config.ts';
import { decrypt, encrypt, hasStoredKey, isPassphraseMode, loadKeyUnlessLocked, MIN_PASSPHRASE, needsStrongerWrap, passFilePath, shredFile, storeKeyMachineProtected, unwrapWithPassphrase, wrapWithPassphrase, writeFileAtomic } from './crypto.ts';
import { Throttle, ThrottledError } from './throttle.ts';
import { Store } from './db.ts';

export function validateConfig(c: Config): void {
  const ids = [...c.banks.map((b) => b.id), ...c.cards.map((x) => x.id)];
  const dup = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dup) throw new Error(`מזהה כפול: ${dup}`);
  const banks = new Set(c.banks.map((b) => b.id));
  for (const card of c.cards) {
    for (const ref of [card.fundingAccount, ...Object.values(card.cardOverrides)]) {
      if (!banks.has(ref)) throw new Error(`הכרטיס "${card.label}" מפנה לחשבון בנק שלא קיים`);
    }
  }
}

/** הגדרות המערכת – נשמרות ב-DB (הסודות מוצפנים). הדשבורד הוא ממשק העריכה. */
export class Settings {
  private cfg: Config | null = null;
  private sec: Secrets | null = null;

  /** אזהרות אבטחה להצגה במסך ההגדרות (למשל הרשאות תיקייה שלא הוגבלו) */
  readonly warnings: string[] = [];
  private readonly throttle: Throttle;
  private checking = false;
  private lastActivityAt = Date.now();

  constructor(readonly store: Store, readonly dataDir: string, private key: Buffer | null, now?: () => number) {
    this.throttle = new Throttle(now);
    if (key) store.unlock(key);
  }

  /** נעול בסיסמה: הנתונים ופרטי ההתחברות לא נגישים עד unlock */
  get locked(): boolean { return this.key === null; }
  get passphraseMode(): boolean { return isPassphraseMode(this.dataDir); }
  /** ב-Windows המפתח אמור להיות עטוף ב-DPAPI. קובץ גלוי אומר שהעטיפה נכשלה */
  get keyUnprotected(): boolean { return process.platform === 'win32' && !process.env.CASHWATCH_MASTER_KEY && fs.existsSync(path.join(this.dataDir, '.keyfile')); }

  recordActivity(now = Date.now()): void { this.lastActivityAt = now; }

  /** נועל רק אחרי שהמשתמש הפעיל נעילה בסיסמה. */
  lockIfIdle(now = Date.now()): boolean {
    if (!this.key || !this.passphraseMode) return false;
    const minutes = this.config.security.autoLockMinutes;
    if (!minutes || now - this.lastActivityAt < minutes * 60_000) return false;
    this.store.lock();
    this.key.fill(0);
    this.key = null;
    this.cfg = null;
    this.sec = null;
    return true;
  }

  /** בדיקת סיסמה אחת בכל רגע: מגביל את הזיכרון של scrypt ומונע עקיפת ההשהיה בניחושים מקבילים */
  private async checkPassphrase(passphrase: string): Promise<{ key: Buffer; file: string }> {
    const wait = this.throttle.waitSeconds();
    if (wait) throw new ThrottledError(wait);
    if (this.checking) throw new ThrottledError(1);
    this.checking = true;
    try {
      const file = fs.readFileSync(passFilePath(this.dataDir), 'utf8');
      const key = await unwrapWithPassphrase(file, passphrase);
      this.throttle.success();
      return { key, file };
    } catch (e) {
      if (e instanceof Error && e.message === 'סיסמה שגויה') this.throttle.fail();
      throw e;
    } finally { this.checking = false; }
  }

  async unlock(passphrase: string): Promise<void> {
    if (this.key) return;
    const { key, file } = await this.checkPassphrase(passphrase);
    if (this.key) return;
    this.store.unlock(key);
    this.key = key;
    this.sec = null;
    this.recordActivity();
    if (needsStrongerWrap(file)) {
      try { writeFileAtomic(passFilePath(this.dataDir), await wrapWithPassphrase(key, passphrase)); }
      catch { this.warnings.push('לא הצלחתי לחזק את קובץ הנעילה. ינסה שוב בפתיחה הבאה.'); }
    }
  }

  /** מפעיל נעילה בסיסמה: המפתח עטוף בסיסמה, ונמחק כל עותק שלו שמוגן רק ע"י המחשב */
  async enablePassphrase(passphrase: string): Promise<void> {
    if (!this.key) throw new Error('המערכת נעולה');
    if (passphrase.length < MIN_PASSPHRASE) throw new Error(`הסיסמה קצרה מדי (לפחות ${MIN_PASSPHRASE} תווים)`);
    const wrapped = await wrapWithPassphrase(this.key, passphrase);
    if (!(await unwrapWithPassphrase(wrapped, passphrase)).equals(this.key)) throw new Error('אימות הנעילה נכשל');
    writeFileAtomic(passFilePath(this.dataDir), wrapped);
    this.recordActivity();
    for (const f of ['.keyfile', '.keyfile.dpapi']) { const p = path.join(this.dataDir, f); if (fs.existsSync(p)) shredFile(p); }
  }

  /** אימות מחדש לפני פעולה שמוציאה סיסמאות מהמערכת */
  async verifyPassphrase(passphrase: string): Promise<void> {
    if (!this.key) throw new Error('המערכת נעולה');
    const { key } = await this.checkPassphrase(passphrase);
    if (!key.equals(this.key)) throw new Error('סיסמה שגויה');
  }

  /** מבטל נעילה בסיסמה (דורש את הסיסמה הנוכחית) וחוזר להגנת המחשב */
  async disablePassphrase(passphrase: string): Promise<void> {
    await this.verifyPassphrase(passphrase);
    if (!this.key) throw new Error('המערכת נעולה');
    storeKeyMachineProtected(this.dataDir, this.key);
    shredFile(passFilePath(this.dataDir));
  }

  /** סגירת התוכנה: איפוס המפתחות וסגירת המסד. מחרוזות מפוענחות לא ניתנות לדריסה ב-JavaScript */
  dispose(): void {
    this.store.close();
    this.key?.fill(0);
    this.key = null;
    this.sec = null;
  }

  get config(): Config {
    if (!this.cfg) {
      const raw = this.store.getKv('config');
      this.cfg = configSchema.parse(raw ? JSON.parse(raw) : {});
      // גרסאות קודמות שמרו את ברירת המחדל 180 שניות בתוך ההגדרות, ולכן שינוי ברירת המחדל לבדו לא הספיק.
      if (this.cfg.scraping.attemptTimeoutSeconds === 180) {
        this.cfg.scraping.attemptTimeoutSeconds = 300;
        this.store.setKv('config', JSON.stringify(this.cfg));
      }
    }
    return this.cfg;
  }

  get secrets(): Secrets {
    // נעול: אין גישה לסודות. סיסמת דשבורד ממשתנה סביבה נאכפת גם כשנעול
    if (!this.key) return secretsSchema.parse(process.env.DASHBOARD_PASSWORD ? { dashboardPassword: process.env.DASHBOARD_PASSWORD } : {});
    if (!this.sec) {
      const raw = this.store.getKv('secrets');
      const parsed = secretsSchema.parse(raw ? JSON.parse(decrypt(this.key, raw)) : {});
      if (process.env.DASHBOARD_PASSWORD) parsed.dashboardPassword = process.env.DASHBOARD_PASSWORD;
      this.sec = parsed;
    }
    return this.sec;
  }

  /** מה שנכנס לגיבוי. סיסמת הדשבורד שייכת למחשב הזה ולא מיוצאת */
  exportable(): { config: Config; secrets: Secrets } {
    if (!this.key) throw new Error('המערכת נעולה');
    const { dashboardPassword: _p, ...secrets } = this.secrets;
    return { config: this.config, secrets };
  }

  /** שחזור מגיבוי. כתובת השרת, סיסמת הדשבורד ומאגר העדכונים נשארים של המחשב הזה */
  restore(d: { config: Config; secrets: Secrets; tables: Record<string, Array<Record<string, unknown>>>; kv: Record<string, string> }): void {
    if (!this.key) throw new Error('המערכת נעולה');
    const config = configSchema.parse({ ...d.config, dashboard: this.config.dashboard, update: { ...d.config.update, repo: this.config.update.repo } });
    validateConfig(config);
    const secrets = secretsSchema.parse({ ...d.secrets, dashboardPassword: this.secrets.dashboardPassword });
    this.store.restoreDump(d.tables, d.kv, JSON.stringify(config), encrypt(this.key, JSON.stringify(secrets)));
    this.cfg = null;
    this.sec = null;
  }

  get hasConfig(): boolean {
    return this.store.getKv('config') !== null;
  }

  updateConfig(mutate: (c: Config) => void): Config {
    const next = structuredClone(this.config);
    mutate(next);
    const parsed = configSchema.parse(next);
    validateConfig(parsed);
    this.store.setKv('config', JSON.stringify(parsed));
    this.cfg = parsed;
    return parsed;
  }

  updateSecrets(mutate: (s: Secrets) => void): void {
    if (!this.key) throw new Error('המערכת נעולה – הזן את סיסמת הנעילה בדשבורד');
    const next = structuredClone(this.secrets);
    mutate(next);
    const parsed = secretsSchema.parse(next);
    this.store.setKv('secrets', encrypt(this.key, JSON.stringify(parsed)));
    this.sec = parsed;
  }

  /** ייבוא חד-פעמי מקבצי config.yaml / secrets.yaml (למי שכבר הגדיר דרכם) */
  importYaml(configPath: string, secretsPath: string): boolean {
    if (this.hasConfig || !fs.existsSync(configPath)) return false;
    const config = configSchema.parse(YAML.parse(fs.readFileSync(configPath, 'utf8')) ?? {});
    validateConfig(config);
    this.store.setKv('config', JSON.stringify(config));
    this.cfg = config;
    if (fs.existsSync(secretsPath) && this.key) {
      const secrets = secretsSchema.parse(YAML.parse(fs.readFileSync(secretsPath, 'utf8')) ?? {});
      this.store.setKv('secrets', encrypt(this.key, JSON.stringify(secrets)));
      this.sec = null;
    }
    return true;
  }
}

export interface OpenedSettings {
  settings: Settings;
  store: Store;
  dataDir: string;
  imported: boolean;
}

export function openSettings(opts: { dataDir?: string; configPath?: string; secretsPath?: string } = {}): OpenedSettings {
  const dataDir = path.resolve(opts.dataDir ?? process.env.CASHWATCH_DATA ?? 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const store = new Store(path.join(dataDir, 'cashwatch.db'));
  let settings: Settings;
  try {
    // מפתח חדש היה הופך נתונים מוצפנים קיימים לאבודים בלי שמישהו ישים לב
    if (store.dependsOnKey && !hasStoredKey(dataDir)) throw new Error(`חסר קובץ מפתח ההצפנה ב-${dataDir}, והנתונים הקיימים מוצפנים איתו. שחזר את הקובץ .keyfile.* מגיבוי, או העבר את תיקיית הנתונים למקום אחר כדי להתחיל מחדש.`);
    settings = new Settings(store, dataDir, loadKeyUnlessLocked(dataDir));
  } catch (e) { store.close(); throw e; }
  const imported = settings.importYaml(
    path.resolve(opts.configPath ?? process.env.CASHWATCH_CONFIG ?? 'config.yaml'),
    path.resolve(opts.secretsPath ?? process.env.CASHWATCH_SECRETS ?? 'secrets.yaml'),
  );
  return { settings, store, dataDir, imported };
}

/** הנתיב של secrets.yaml הישן (טקסט גלוי, מהגרסאות הראשונות) */
export function legacySecretsPath(): string {
  return path.resolve(process.env.CASHWATCH_SECRETS ?? 'secrets.yaml');
}

/**
 * מחיקה מאובטחת של secrets.yaml הישן – **רק לפי בקשה מפורשת של המשתמש** (כפתור בהגדרות), לעולם לא אוטומטית.
 * (גרסה 1.2.14 מחקה אותו אוטומטית מתוך בדיקה וגרמה למחיקת קובץ אמיתי; לכן אין יותר שום מחיקה אוטומטית.)
 */
export function deleteLegacySecretsFile(secretsPath: string): boolean {
  if (!fs.existsSync(secretsPath)) return false;
  shredFile(secretsPath);
  return true;
}
