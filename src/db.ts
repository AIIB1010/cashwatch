import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Vault, writeFileAtomic } from './crypto.ts';
import type { Finding, ISODate, RecurringItem, Txn } from './types.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS balances (
  account_id TEXT PRIMARY KEY, label TEXT, balance REAL, balance_at TEXT);
CREATE TABLE IF NOT EXISTS balance_history (
  account_id TEXT, at TEXT, balance REAL);
CREATE INDEX IF NOT EXISTS ix_bh ON balance_history(account_id, at);
CREATE TABLE IF NOT EXISTS txns (
  id TEXT PRIMARY KEY, source_id TEXT NOT NULL, kind TEXT NOT NULL, account_ref TEXT NOT NULL,
  date TEXT NOT NULL, processed_date TEXT NOT NULL, amount REAL NOT NULL,
  description TEXT, memo TEXT, status TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_txn ON txns(source_id, date);
CREATE TABLE IF NOT EXISTS recurring (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, kind TEXT NOT NULL, account_id TEXT NOT NULL,
  amount REAL NOT NULL, day_of_month INTEGER NOT NULL, interval_months INTEGER NOT NULL DEFAULT 1,
  anchor_month TEXT, calendar TEXT NOT NULL DEFAULT 'gregorian', hebrew_month TEXT, hebrew_year INTEGER,
  match TEXT, tolerance_pct REAL NOT NULL DEFAULT 10, grace_days INTEGER NOT NULL DEFAULT 3,
  active INTEGER NOT NULL DEFAULT 1, start_date TEXT, end_date TEXT, note TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS alert_state (
  key TEXT PRIMARY KEY, kind TEXT, severity TEXT, title TEXT, body TEXT, fingerprint TEXT,
  first_seen TEXT, last_seen TEXT, last_notified TEXT, resolved_at TEXT, dismissed_fingerprint TEXT);
CREATE TABLE IF NOT EXISTS source_status (
  source_id TEXT PRIMARY KEY, last_attempt_at TEXT, last_success_at TEXT, last_error TEXT, last_duration_ms INTEGER);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, started_at TEXT, finished_at TEXT, trigger TEXT, ok INTEGER, summary TEXT);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS source_log (id INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT, at TEXT, ok INTEGER, error_type TEXT, duration_ms INTEGER);
CREATE INDEX IF NOT EXISTS ix_sl ON source_log(source_id, id);
CREATE TABLE IF NOT EXISTS card_charge_overrides (
  source_id TEXT NOT NULL, funding_account TEXT NOT NULL, charge_date TEXT NOT NULL, amount_cents INTEGER NOT NULL,
  confirmed_at TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'paid',
  PRIMARY KEY(source_id, funding_account, charge_date, amount_cents));
`;

export interface SourceStatusRow {
  sourceId: string;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  lastDurationMs: number | null;
}

export interface AlertRow extends Finding {
  firstSeen: string;
  lastSeen: string;
  lastNotified: string | null;
  resolvedAt: string | null;
  dismissedFingerprint: string | null;
}

type Row = Record<string, unknown>;

/**
 * מה מוצפן בכל טבלה. cols עוברות לעמודה sealed (AES-256-GCM) ונמחקות מהעמודות הגלויות; bind = עמודות גלויות שקשורות
 * לערך המוצפן, כך ששורה שהועתקה או ששדה גלוי בה שונה לא תיפתח. תאריכים ומזהי מקור נשארים גלויים לצורך שאילתות.
 */
const SEALED = {
  balances: { bind: ['account_id', 'balance_at'], cols: ['label', 'balance'] },
  balance_history: { bind: ['account_id', 'at'], cols: ['balance'] },
  txns: { bind: ['id', 'source_id', 'kind', 'account_ref', 'date', 'processed_date', 'status'], cols: ['amount', 'description', 'memo', 'original_amount', 'original_currency', 'installment_no', 'installment_total', 'category', 'identifier', 'txn_type'] },
  recurring: { bind: ['id'], cols: ['name', 'amount', 'match', 'note', 'auto_key'] },
  alert_state: { bind: ['key'], cols: ['severity', 'title', 'body', 'fingerprint', 'dismissed_fingerprint'] },
  runs: { bind: ['id'], cols: ['summary'] },
  // amount_cents הגלוי מוחלף ב-HMAC, כי הוא חלק מהמפתח הראשי של הטבלה
  card_charge_overrides: { bind: ['source_id', 'funding_account', 'charge_date'], cols: ['amount_cents'] },
} as const;
type SealedTable = keyof typeof SEALED;
/** ערך חלופי לעמודות NOT NULL שתוכנן עבר להצפנה */
const BLANK: Partial<Record<SealedTable, Row>> = { txns: { amount: 0 }, recurring: { name: '', amount: 0, note: '' } };
/** טבלאות שחסר בהן משפיע על התחזית */
const FORECAST_TABLES = new Set<string>(['balances', 'txns', 'recurring', 'card_charge_overrides']);

/** ערכי kv שנדרשים לפני פתיחת הנעילה, או שכבר מוצפנים/מגובבים בעצמם. כל השאר מוצפן */
const PLAIN_KV = new Set(['config', 'secrets', 'api_token_hash', 'update_cache', 'update_notified', 'key_check', 'cleanup_pending', 'acl_applied', 'sessions']);
/** כל טבלאות הנתונים. kv מטופל בנפרד */
const BACKUP_TABLES = [...(Object.keys(SEALED) as SealedTable[]), 'source_status', 'source_log'] as const;
const ALLOWED: Record<string, string[]> = { 'txns.kind': ['bank', 'card'], 'txns.status': ['completed', 'pending'], 'recurring.kind': ['expense', 'income'] };
const DB_VERSION = 1;
const MAX_CACHED_ROWS = 50_000;
export const BACKUP_NAME = 'cashwatch-before-encryption.bak';

export class LockedError extends Error { constructor() { super('המערכת נעולה – הזן את סיסמת הנעילה בדשבורד'); } }

/** נקודות התערבות לבדיקות ההמרה בלבד */
export interface StoreHooks { freeBytes?: () => number; onRow?: (table: string) => void; vacuum?: () => void }

export class Store {
  readonly db: DatabaseSync;
  /** הודעות מההמרה ומשגיאות שלמות, עד שמישהו רושם אותן ביומן */
  log: (msg: string) => void = (m) => { this.notices.push(m); };
  readonly notices: string[] = [];
  private vault: Vault | null = null;
  private readonly stmts = new Map<string, StatementSync>();
  private readonly bad = new Map<string, { table: string; source: string | null }>();
  private readonly cache = new Map<string, { since: ISODate; token: string; rows: Txn[] }>();
  constructor(private readonly file: string, key?: Buffer, private readonly hooks: StoreHooks = {}) {
    this.db = new DatabaseSync(file);
    try { this.init(); if (key) this.unlock(key); } catch (e) { this.db.close(); throw e; }
  }
  private init(): void {
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
    const cols = (this.db.prepare('PRAGMA table_info(recurring)').all() as Array<{ name: string }>).map((c) => c.name);
    const tcols = (this.db.prepare('PRAGMA table_info(txns)').all() as Array<{ name: string }>).map((c) => c.name);
    const ocols = (this.db.prepare('PRAGMA table_info(card_charge_overrides)').all() as Array<{ name: string }>).map((c) => c.name);
    const acols = (this.db.prepare('PRAGMA table_info(alert_state)').all() as Array<{ name: string }>).map((c) => c.name);
    if (!ocols.includes('state')) this.db.exec("ALTER TABLE card_charge_overrides ADD COLUMN state TEXT NOT NULL DEFAULT 'paid'");
    if (!acols.includes('dismissed_fingerprint')) this.db.exec('ALTER TABLE alert_state ADD COLUMN dismissed_fingerprint TEXT');
    for (const [c, def] of [['original_amount', 'REAL'], ['original_currency', 'TEXT'], ['installment_no', 'INTEGER'], ['installment_total', 'INTEGER'], ['category', 'TEXT'], ['identifier', 'TEXT'], ['txn_type', 'TEXT']] as const) {
      if (!tcols.includes(c)) this.db.exec(`ALTER TABLE txns ADD COLUMN ${c} ${def}`);
    }
    for (const [c, def] of [['auto', 'INTEGER NOT NULL DEFAULT 0'], ['auto_key', 'TEXT'], ['reviewed', 'INTEGER NOT NULL DEFAULT 1']] as const) {
      if (!cols.includes(c)) this.db.exec(`ALTER TABLE recurring ADD COLUMN ${c} ${def}`);
    }
    for (const [c, def] of [['calendar', "TEXT NOT NULL DEFAULT 'gregorian'"], ['hebrew_month', 'TEXT'], ['hebrew_year', 'INTEGER']] as const) {
      if (!cols.includes(c)) this.db.exec(`ALTER TABLE recurring ADD COLUMN ${c} ${def}`);
    }
    for (const t of Object.keys(SEALED)) {
      if (!(this.db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).some((c) => c.name === 'sealed')) this.db.exec(`ALTER TABLE ${t} ADD COLUMN sealed BLOB`);
    }
  }
  close() { this.cache.clear(); this.stmts.clear(); this.vault?.destroy(); this.vault = null; this.db.close(); }

  /** נועל את שורות המידע הרגישות בלי לסגור את חיבור SQLite; אפשר לפתוח אותו שוב עם המפתח. */
  lock(): void { this.cache.clear(); this.vault?.destroy(); this.vault = null; }

  private q(sql: string): StatementSync {
    let st = this.stmts.get(sql);
    if (!st) { st = this.db.prepare(sql); this.stmts.set(sql, st); }
    return st;
  }
  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const v = fn(); this.db.exec('COMMIT'); return v; } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  /**
   * משתנה בכל כתיבה למסד: total_changes מכסה את החיבור הזה, data_version מכסה תהליכים אחרים
   * (לפי התיעוד של SQLite הוא לא משתנה בכתיבות של אותו חיבור, ולכן צריך את שניהם).
   */
  token(): string {
    const own = (this.q('SELECT total_changes() AS n').get() as { n: number }).n;
    return `${own}|${(this.q('PRAGMA data_version').get() as { data_version: number }).data_version}`;
  }

  // ---------- הצפנה ----------
  get locked(): boolean { return this.vault === null; }
  private need(): Vault { if (!this.vault) throw new LockedError(); return this.vault; }
  private context(table: SealedTable, row: Row): string { return JSON.stringify([table, ...SEALED[table].bind.map((c) => row[c])]); }
  private sealRow(table: SealedTable, row: Row, vault = this.need()): Buffer {
    const payload: Row = {};
    for (const c of SEALED[table].cols) if (row[c] !== null && row[c] !== undefined) payload[c] = row[c];
    return vault.seal(this.context(table, row), JSON.stringify(payload));
  }
  private readSealed(table: SealedTable, row: Row, vault = this.need()): Row {
    if (!(row.sealed instanceof Uint8Array)) throw new Error('שורה לא מוצפנת');
    const payload = JSON.parse(vault.open(this.context(table, row), row.sealed).toString('utf8')) as Row;
    const out: Row = { ...row };
    for (const c of SEALED[table].cols) out[c] = payload[c] ?? null;
    return out;
  }
  /** פותח שורות. שורה פגומה מדולגת (לא נמחקת) ונרשמת, כדי שהתחזית תסומן כחלקית */
  private openRows(table: SealedTable, rows: Row[]): Row[] {
    this.need();
    const out: Row[] = [];
    for (const row of rows) {
      const id = SEALED[table].bind.map((c) => row[c]).join('|');
      try { out.push(this.readSealed(table, row)); this.bad.delete(`${table}|${id}`); }
      catch { this.report(table, id, (row.source_id ?? row.account_id ?? null) as string | null); }
    }
    return out;
  }
  private openRow(table: SealedTable, row: Row | undefined): Row | null { return row ? this.openRows(table, [row])[0] ?? null : null; }
  private report(table: string, id: string, source: string | null): void {
    const k = `${table}|${id}`;
    if (!this.bad.has(k)) this.log(`⚠️ רשומה לא נקראה (הצפנה או שלמות): ${table} ${id.slice(0, 80)}`);
    this.bad.set(k, { table, source });
  }
  /** רשומות שלא נקראו ומשפיעות על התחזית, לפי מקור */
  unreadable(): Map<string | null, number> {
    const out = new Map<string | null, number>();
    for (const b of this.bad.values()) if (FORECAST_TABLES.has(b.table)) out.set(b.source, (out.get(b.source) ?? 0) + 1);
    return out;
  }
  /** הצפנת קובץ אבחון (צילום כשל, נתוני debug) */
  sealFile(file: string, data: Uint8Array): void { writeFileAtomic(file, this.need().seal(`file:${path.basename(file)}`, data)); }
  openFile(file: string): Buffer { return this.need().open(`file:${path.basename(file)}`, fs.readFileSync(file)); }

  /** האם המסד כבר תלוי במפתח קיים (ואז אסור ליצור מפתח חדש) */
  get dependsOnKey(): boolean { return this.getKv('key_check') !== null || this.getKv('secrets') !== null; }
  private version(): number { return (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version; }

  /** פותח את הנתונים במפתח. מסד מגרסה ישנה מומר להצפנה בפעם הראשונה */
  unlock(master: Buffer): void {
    if (this.vault) return;
    const vault = new Vault(master);
    try {
      if (this.version() > DB_VERSION) throw new Error('מסד הנתונים נשמר בגרסה חדשה יותר של CashWatch. עדכן את התוכנה.');
      if (this.version() < DB_VERSION) this.migrate(vault);
      const check = this.getKv('key_check');
      try { vault.open('key_check', Buffer.from(check ?? '', 'base64')); }
      catch { throw new Error('מפתח ההצפנה לא מתאים למסד הנתונים. שחזר את קובץ המפתח המקורי (.keyfile.*) של תיקיית data הזו.'); }
      if (this.getKv('cleanup_pending')) this.cleanup();
    } catch (e) { vault.destroy(); throw e; }
    this.vault = vault;
  }

  private migrate(vault: Vault): void {
    const db = this.db;
    const tables = Object.keys(SEALED) as SealedTable[];
    const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
    const plainKv = [...PLAIN_KV].map((k) => `'${k}'`).join(',');
    const total = tables.reduce((n, t) => n + count(`SELECT COUNT(*) AS n FROM ${t}`), 0) + count(`SELECT COUNT(*) AS n FROM kv WHERE k NOT IN (${plainKv})`);
    const onDisk = this.file !== ':memory:' && total > 0;
    if (total) {
      const state = (db.prepare('PRAGMA integrity_check(1)').get() as { integrity_check: string }).integrity_check;
      if (state !== 'ok') throw new Error(`מסד הנתונים פגום ולא הומר להצפנה (הקובץ לא שונה): ${state.slice(0, 120)}`);
    }
    if (onDisk) {
      const size = [this.file, `${this.file}-wal`].reduce((n, f) => n + (fs.existsSync(f) ? fs.statSync(f).size : 0), 0);
      const st = fs.statfsSync(path.dirname(path.resolve(this.file)));
      const free = this.hooks.freeBytes?.() ?? st.bavail * st.bsize;
      // גיבוי + עד פי 2 ל-VACUUM (sqlite.org/lang_vacuum.html) + מרווח
      if (free < size * 4) throw new Error(`אין מספיק מקום פנוי בדיסק להצפנת הנתונים: נדרשים ${Math.ceil(size * 4 / 1e6)}MB. פנה מקום והפעל שוב. הנתונים לא שונו.`);
    }
    db.exec('PRAGMA temp_store = MEMORY; PRAGMA secure_delete = ON;');
    // הגיבוי נקרא מהקובץ עצמו, ולכן ה-WAL חייב להיות ריק בזמן שמחזיקים את נעילת הכתיבה
    for (let i = 0; ; i++) {
      if (onDisk) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      db.exec('BEGIN IMMEDIATE');
      const wal = `${this.file}-wal`;
      if (!onDisk || !fs.existsSync(wal) || fs.statSync(wal).size === 0) break;
      db.exec('ROLLBACK');
      if (i >= 5) throw new Error('תהליך אחר של CashWatch כותב למסד הנתונים. סגור אותו והפעל שוב.');
    }
    try {
      if (this.version() >= DB_VERSION) { db.exec('ROLLBACK'); return; } // תהליך אחר הספיק להמיר
      if (onDisk) {
        const image = fs.readFileSync(this.file);
        const backup = path.join(path.dirname(this.file), BACKUP_NAME);
        writeFileAtomic(backup, vault.seal(`file:${BACKUP_NAME}`, image));
        if (!vault.open(`file:${BACKUP_NAME}`, fs.readFileSync(backup)).equals(image)) throw new Error('אימות הגיבוי נכשל');
      }
      for (const t of tables) {
        const { bind, cols } = SEALED[t];
        const upd = db.prepare(`UPDATE ${t} SET ${[...(t === 'txns' ? ['id=?'] : []), ...cols.map((c) => `${c}=?`), 'sealed=?'].join(',')} WHERE rowid=?`);
        const back = db.prepare(`SELECT * FROM ${t} WHERE rowid=?`);
        for (const { _rid, ...orig } of db.prepare(`SELECT rowid AS _rid, * FROM ${t}`).all() as Array<Row & { _rid: number }>) {
          this.hooks.onRow?.(t);
          const row: Row = t === 'txns' ? { ...orig, id: this.txnId(vault, String(orig.id)) } : orig;
          const blank = cols.map((c) => (t === 'card_charge_overrides' ? this.centsKey(vault, row) : BLANK[t]?.[c] ?? null)) as SQLInputValue[];
          upd.run(...(t === 'txns' ? [row.id as string] : []), ...blank, this.sealRow(t, row, vault), _rid);
          const read = this.readSealed(t, back.get(_rid) as Row, vault);
          for (const c of [...bind, ...cols]) if ((read[c] ?? null) !== (row[c] ?? null)) throw new Error(`אימות ההצפנה נכשל בטבלה ${t}`);
        }
      }
      for (const { k, v } of db.prepare(`SELECT k, v FROM kv WHERE k NOT IN (${plainKv})`).all() as Array<{ k: string; v: string | null }>) {
        this.hooks.onRow?.('kv');
        const sealed = vault.seal(`kv:${k}`, v ?? '');
        if (vault.open(`kv:${k}`, sealed).toString('utf8') !== (v ?? '')) throw new Error('אימות ההצפנה נכשל בטבלה kv');
        db.prepare('UPDATE kv SET v=? WHERE k=?').run(sealed, k);
      }
      this.setKv('key_check', vault.seal('key_check', 'ok').toString('base64'));
      if (total) this.setKv('cleanup_pending', '1');
      db.exec(`PRAGMA user_version = ${DB_VERSION}`);
      db.exec('COMMIT');
    } catch (e) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw new Error(`הצפנת הנתונים נכשלה, ושום נתון לא שונה: ${e instanceof Error ? e.message : e}`);
    }
    if (total) this.log(`🔐 ${total} רשומות הוצפנו. גיבוי מוצפן של המצב הקודם: ${BACKUP_NAME}`);
  }

  /** מנקה מהדיסק שאריות של נתונים גלויים אחרי ההמרה. אם נכשל – ינסה שוב בהפעלה הבאה */
  private cleanup(): void {
    try {
      if (this.hooks.vacuum) this.hooks.vacuum();
      this.stmts.clear();
      this.db.exec('PRAGMA temp_store = MEMORY; VACUUM;');
      const checkpoint = () => { if ((this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number }).busy) throw new Error('המסד בשימוש'); };
      checkpoint();
      this.db.prepare("DELETE FROM kv WHERE k='cleanup_pending'").run();
      checkpoint();
    } catch (e) { this.log(`⚠️ ניקוי שאריות אחרי ההצפנה לא הושלם, ינסה שוב בהפעלה הבאה (${e instanceof Error ? e.message : e})`); }
  }

  private txnId(vault: Vault, id: string): string { const [base, n] = id.split('#'); return `${vault.mac(base!).slice(0, 20)}#${n ?? 1}`; }
  private newTxnId(vault: Vault, counts: Map<string, number>, parts: string[]): string {
    const base = createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 20);
    const n = (counts.get(base) ?? 0) + 1;
    counts.set(base, n);
    return this.txnId(vault, `${base}#${n}`);
  }
  private centsKey(vault: Vault, r: Row): Buffer { return Buffer.from(vault.mac(JSON.stringify([r.source_id, r.funding_account, r.charge_date, r.amount_cents])).slice(0, 32), 'hex'); }

  // ---------- גיבוי ושחזור ----------
  counts(): { txns: number; from: string | null; to: string | null; recurring: number } {
    this.need();
    return this.q('SELECT COUNT(*) AS txns, MIN(date) AS "from", MAX(date) AS "to", (SELECT COUNT(*) FROM recurring) AS recurring FROM txns').get() as { txns: number; from: string | null; to: string | null; recurring: number };
  }
  /** כל הנתונים מפוענחים, חוץ ממה ששייך למחשב הזה (טוקן API, מטמון עדכונים, סימוני מפתח). config ו-secrets מיוצאים ב-Settings */
  dump(): { tables: Record<string, Row[]>; kv: Record<string, string>; unreadable: number } {
    const vault = this.need();
    const tables: Record<string, Row[]> = {}, kv: Record<string, string> = {};
    let unreadable = 0;
    this.db.exec('BEGIN'); // תמונה אחת של כל הטבלאות
    try {
      for (const t of BACKUP_TABLES) {
        const raw = this.db.prepare(`SELECT * FROM ${t}`).all() as Row[];
        // ריצה שלא הסתיימה היא שורה תקינה בלי תוכן מוצפן
        const rows = t in SEALED ? raw.flatMap((r) => (t === 'runs' && !r.sealed ? [r] : this.openRows(t as SealedTable, [r]))) : raw;
        unreadable += raw.length - rows.length;
        // מזהה תנועה תלוי במפתח של המחשב, ולכן מחושב מחדש בשחזור
        tables[t] = rows.map(({ sealed: _s, ...r }) => { if (t === 'txns') delete r.id; return r; });
      }
      for (const { k, v } of this.db.prepare('SELECT k, v FROM kv').all() as Array<{ k: string; v: Uint8Array }>) {
        if (PLAIN_KV.has(k)) continue;
        try { kv[k] = vault.open(`kv:${k}`, v).toString('utf8'); } catch { unreadable++; this.report('kv', k, null); }
      }
    } finally { this.db.exec('COMMIT'); }
    return { tables, kv, unreadable };
  }
  /** בודק שורות גיבוי מול מבנה הטבלאות, ומחזיר רק עמודות מוכרות. עמודה חסרה (גיבוי ישן) מקבלת את ברירת המחדל */
  checkDump(tables: Record<string, Row[]>): Record<string, Row[]> {
    const out: Record<string, Row[]> = {};
    for (const t of BACKUP_TABLES) {
      const cols = (this.db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string; type: string; notnull: number; dflt_value: unknown }>).filter((c) => c.name !== 'sealed' && !(t === 'txns' && c.name === 'id'));
      out[t] = (tables[t] ?? []).map((row, i) => {
        const clean: Row = {};
        for (const c of cols) {
          let v = row[c.name];
          const bad = () => new Error(`ערך לא תקין בטבלה ${t}, שורה ${i + 1}, שדה ${c.name}`);
          if (v === undefined || v === null) {
            if (c.notnull && (v === null || c.dflt_value === null)) throw bad();
            if (v === null) clean[c.name] = null;
            continue;
          }
          if (c.type === 'TEXT') { if (typeof v === 'number') v = String(v); if (typeof v !== 'string') throw bad(); }
          else if (typeof v !== 'number' || !Number.isFinite(v)) throw bad();
          if (['date', 'processed_date', 'charge_date'].includes(c.name) && !/^\d{4}-\d{2}-\d{2}$/.test(v as string)) throw bad();
          const allowed = ALLOWED[`${t}.${c.name}`];
          if (allowed && !allowed.includes(v as string)) throw bad();
          clean[c.name] = v;
        }
        if (t === 'runs' && clean.summary) JSON.parse(clean.summary as string);
        return clean;
      });
    }
    return out;
  }
  /** מחליף את כל הנתונים בטרנזקציה אחת: כשל באמצע משאיר את הנתונים הקיימים כמו שהם */
  restoreDump(tables: Record<string, Row[]>, kv: Record<string, string>, config: string, secrets: string): void {
    const vault = this.need();
    const checked = this.checkDump(tables);
    this.tx(() => {
      const ids = new Map<string, number>();
      for (const t of BACKUP_TABLES) {
        this.db.prepare(`DELETE FROM ${t}`).run();
        for (const orig of checked[t]!) {
          this.hooks.onRow?.(t);
          let row = orig;
          if (t in SEALED) {
            const st = t as SealedTable;
            if (t === 'txns') row = { ...row, id: this.newTxnId(vault, ids, [row.source_id, row.account_ref, row.date, row.processed_date, (row.amount as number).toFixed(2), row.description ?? '', row.memo ?? ''] as string[]) };
            const plain: Row = { ...row, sealed: t === 'runs' && row.summary == null ? null : this.sealRow(st, row, vault) };
            for (const c of SEALED[st].cols) plain[c] = t === 'card_charge_overrides' ? this.centsKey(vault, row) : BLANK[st]?.[c] ?? null;
            row = plain;
          }
          const names = Object.keys(row);
          this.q(`INSERT INTO ${t}(${names.join(',')}) VALUES(${names.map(() => '?').join(',')})`).run(...(Object.values(row) as SQLInputValue[]));
        }
      }
      this.db.prepare(`DELETE FROM kv WHERE k NOT IN (${[...PLAIN_KV].map((k) => `'${k}'`).join(',')})`).run();
      for (const [k, v] of Object.entries(kv)) if (!PLAIN_KV.has(k)) this.setKv(k, v);
      this.setKv('config', config);
      this.setKv('secrets', secrets);
    });
    this.bad.clear();
    this.cache.clear();
  }

  // ---------- יתרות ----------
  setBalance(accountId: string, label: string, balance: number, atIso: string) {
    const row = { account_id: accountId, at: atIso, balance_at: atIso, label, balance };
    this.q('INSERT INTO balances(account_id,balance_at,sealed) VALUES(?,?,?) ON CONFLICT(account_id) DO UPDATE SET balance_at=excluded.balance_at,sealed=excluded.sealed').run(accountId, atIso, this.sealRow('balances', row));
    this.q('INSERT INTO balance_history(account_id,at,sealed) VALUES(?,?,?)').run(accountId, atIso, this.sealRow('balance_history', row));
  }
  getBalance(accountId: string): { balance: number; at: string } | null {
    const r = this.openRow('balances', this.q('SELECT * FROM balances WHERE account_id=?').get(accountId) as Row | undefined);
    return r ? { balance: r.balance as number, at: r.balance_at as string } : null;
  }
  /** יתרה ידנית (לבנקים שלא מחזירים יתרה): הסכום שהמשתמש הזין ותאריך ההזנה. מתעדכנת לפי תנועות מאוחרות יותר */
  setAnchor(accountId: string, amount: number, date: string): void {
    this.setKv(`balance_anchor:${accountId}`, JSON.stringify({ amount, date }));
  }
  getAnchor(accountId: string): { amount: number; date: string } | null {
    const raw = this.getKv(`balance_anchor:${accountId}`);
    return raw ? (JSON.parse(raw) as { amount: number; date: string }) : null;
  }

  balanceHistory(accountId: string, sinceIso: string): Array<{ at: string; balance: number }> {
    return this.openRows('balance_history', this.q('SELECT * FROM balance_history WHERE account_id=? AND at>=? ORDER BY at').all(accountId, sinceIso) as Row[]).map((r) => ({ at: r.at as string, balance: r.balance as number }));
  }

  // ---------- תנועות ----------
  /**
   * מחליף את התמונה העדכנית של מקור: מוחק תנועות "חיות" (בטווח הסריקה או ממתינות) ומכניס מחדש.
   * כך עסקה שהייתה ממתינה והפכה לסופית לא תוכפל.
   */
  replaceTxns(sourceId: string, kind: 'bank' | 'card', since: ISODate, txns: Omit<Txn, 'id' | 'sourceId'>[]): number {
    const vault = this.need();
    const counts = new Map<string, number>();
    const rows = txns.map((t) => {
      return { ...t, id: this.newTxnId(vault, counts, [sourceId, t.accountRef, t.date, t.processedDate, t.amount.toFixed(2), t.description, t.memo]), sourceId };
    });
    this.tx(() => {
      this.q("DELETE FROM txns WHERE source_id=? AND (date>=? OR processed_date>=? OR status='pending')").run(sourceId, since, since);
      const ins = this.q('INSERT OR REPLACE INTO txns(id,source_id,kind,account_ref,date,processed_date,amount,status,sealed) VALUES(?,?,?,?,?,?,0,?,?)');
      for (const r of rows) {
        const row = {
          id: r.id, source_id: sourceId, kind, account_ref: r.accountRef, date: r.date, processed_date: r.processedDate, status: r.status, amount: r.amount, description: r.description, memo: r.memo,
          original_amount: r.originalAmount, original_currency: r.originalCurrency, installment_no: r.installmentNo, installment_total: r.installmentTotal, category: r.category, identifier: r.identifier == null ? null : String(r.identifier), txn_type: r.txnType,
        };
        ins.run(r.id, sourceId, kind, r.accountRef, r.date, r.processedDate, r.status, this.sealRow('txns', row, vault));
      }
    });
    this.forget('txns', sourceId); // שורות פגומות שהוחלפו; מה שנשאר פגום יזוהה בקריאה הבאה
    return rows.length;
  }
  countTxnsSince(sourceId: string, since: ISODate): number {
    return (this.db.prepare('SELECT COUNT(*) AS c FROM txns WHERE source_id=? AND date>=?').get(sourceId, since) as { c: number }).c;
  }
  getTxns(kind: 'bank' | 'card', since: ISODate): Txn[] {
    this.need();
    const token = this.token();
    const hit = this.cache.get(kind);
    if (hit?.token === token && hit.since <= since) return hit.since === since ? [...hit.rows] : hit.rows.filter((t) => t.date >= since || t.processedDate >= since);
    // טוענים את החלון הרחב ביותר שביקשו, כדי שהלוח וזיהוי הדפוסים ישתמשו באותו פענוח
    const from = hit && hit.since < since ? hit.since : since;
    const raw = this.q('SELECT * FROM txns WHERE kind=? AND (date>=? OR processed_date>=?) ORDER BY date').all(kind, from, from) as Row[];
    const rows = this.openRows('txns', raw).map((r) => Object.freeze({
      id: r.id as string, sourceId: r.source_id as string, accountRef: r.account_ref as string,
      date: r.date as string, processedDate: r.processed_date as string, amount: r.amount as number,
      description: (r.description as string) ?? '', memo: (r.memo as string) ?? '', status: r.status as 'completed' | 'pending',
    }));
    if (raw.length <= MAX_CACHED_ROWS) this.cache.set(kind, { since: from, token, rows }); else this.cache.delete(kind);
    return from === since ? [...rows] : rows.filter((t) => t.date >= since || t.processedDate >= since);
  }
  private forget(table: string, source: string): void { for (const [k, b] of this.bad) if (b.table === table && b.source === source) this.bad.delete(k); }

  /** שליפה גמישה לתנועות (ל-API): לפי מקור, טווח תאריכים וסטטוס */
  queryTxns(q: { sourceId?: string; from?: ISODate; to?: ISODate; status?: 'completed' | 'pending'; limit?: number; offset?: number }): Txn[] {
    const where: string[] = []; const args: Array<string | number> = [];
    if (q.sourceId) { where.push('source_id=?'); args.push(q.sourceId); }
    if (q.from) { where.push('date>=?'); args.push(q.from); }
    if (q.to) { where.push('date<=?'); args.push(q.to); }
    if (q.status) { where.push('status=?'); args.push(q.status); }
    const limit = Math.min(Math.max(q.limit ?? 1000, 1), 10_000);
    const sql = `SELECT * FROM txns ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY date DESC, id LIMIT ? OFFSET ?`;
    const rows = this.openRows('txns', this.db.prepare(sql).all(...args, limit, Math.max(q.offset ?? 0, 0)) as Row[]);
    return rows.map((r) => ({
      id: r.id as string, sourceId: r.source_id as string, accountRef: r.account_ref as string,
      date: r.date as string, processedDate: r.processed_date as string, amount: r.amount as number,
      description: (r.description as string) ?? '', memo: (r.memo as string) ?? '', status: r.status as 'completed' | 'pending',
      originalAmount: (r.original_amount as number | null) ?? null, originalCurrency: (r.original_currency as string | null) ?? null,
      installmentNo: (r.installment_no as number | null) ?? null, installmentTotal: (r.installment_total as number | null) ?? null,
      category: (r.category as string | null) ?? null, identifier: (r.identifier as string | null) ?? null, txnType: (r.txn_type as string | null) ?? null,
    }));
  }

  // ---------- אישורי חיובי אשראי ידניים ----------
  confirmCardCharge(sourceId: string, fundingAccount: string, date: ISODate, amount: number, atIso: string, state: 'paid' | 'not-paid' = 'paid'): void {
    const row = { source_id: sourceId, funding_account: fundingAccount, charge_date: date, amount_cents: Math.round(amount * 100) };
    this.q('INSERT INTO card_charge_overrides(source_id,funding_account,charge_date,amount_cents,confirmed_at,state,sealed) VALUES(?,?,?,?,?,?,?) ON CONFLICT(source_id,funding_account,charge_date,amount_cents) DO UPDATE SET confirmed_at=excluded.confirmed_at,state=excluded.state,sealed=excluded.sealed')
      .run(sourceId, fundingAccount, date, this.centsKey(this.need(), row), atIso, state, this.sealRow('card_charge_overrides', row));
  }
  unconfirmCardCharge(sourceId: string, fundingAccount: string, date: ISODate, amount: number): boolean {
    const k = this.centsKey(this.need(), { source_id: sourceId, funding_account: fundingAccount, charge_date: date, amount_cents: Math.round(amount * 100) });
    return this.q('DELETE FROM card_charge_overrides WHERE source_id=? AND funding_account=? AND charge_date=? AND amount_cents=?').run(sourceId, fundingAccount, date, k).changes > 0;
  }
  cardChargeOverrideKeys(state: 'paid' | 'not-paid'): Set<string> {
    const rows = this.openRows('card_charge_overrides', this.q('SELECT * FROM card_charge_overrides WHERE state=?').all(state) as Row[]);
    return new Set(rows.map((r) => `${r.source_id as string}|${r.funding_account as string}|${r.charge_date as string}|${r.amount_cents as number}`));
  }
  confirmedCardChargeKeys(): Set<string> { return this.cardChargeOverrideKeys('paid'); }

  // ---------- הוראות קבועות ----------
  private rowToItem(r: Record<string, unknown>): RecurringItem {
    return {
      id: r.id as number, name: r.name as string, kind: r.kind as 'expense' | 'income', accountId: r.account_id as string,
      amount: r.amount as number, dayOfMonth: r.day_of_month as number, intervalMonths: r.interval_months as number,
      anchorMonth: (r.anchor_month as string) || null, match: (r.match as string) || null, tolerancePct: r.tolerance_pct as number,
      graceDays: r.grace_days as number, active: !!r.active, startDate: (r.start_date as string) || null,
      endDate: (r.end_date as string) || null, note: (r.note as string) ?? '',
      calendar: (r.calendar as 'gregorian' | 'hebrew') || 'gregorian', hebrewMonth: (r.hebrew_month as string) || null, hebrewYear: (r.hebrew_year as number) || null,
      auto: !!r.auto, autoKey: (r.auto_key as string) || null, reviewed: r.reviewed === undefined ? true : !!r.reviewed,
    };
  }
  listRecurring(): RecurringItem[] {
    const cmp = (a: string | number, b: string | number) => (a < b ? -1 : a > b ? 1 : 0);
    return this.openRows('recurring', this.q('SELECT * FROM recurring').all() as Row[]).map((r) => this.rowToItem(r))
      .sort((a, b) => cmp(b.kind, a.kind) || a.dayOfMonth - b.dayOfMonth || cmp(a.name, b.name));
  }
  saveRecurring(item: Omit<RecurringItem, 'id'> & { id?: number }): RecurringItem {
    const vals = [item.kind, item.accountId, item.dayOfMonth, item.intervalMonths, item.anchorMonth, item.calendar ?? 'gregorian', item.hebrewMonth ?? null, item.hebrewYear ?? null, item.tolerancePct, item.graceDays, item.active ? 1 : 0, item.startDate, item.endDate, item.auto ? 1 : 0, item.reviewed === false ? 0 : 1];
    const seal = (id: number) => this.sealRow('recurring', { id, name: item.name, amount: item.amount, match: item.match, note: item.note, auto_key: item.autoKey });
    if (item.id) {
      const r = this.q('UPDATE recurring SET kind=?,account_id=?,day_of_month=?,interval_months=?,anchor_month=?,calendar=?,hebrew_month=?,hebrew_year=?,tolerance_pct=?,grace_days=?,active=?,start_date=?,end_date=?,auto=?,reviewed=?,sealed=? WHERE id=?').run(...vals, seal(item.id), item.id);
      if (!r.changes) throw new Error('הפריט לא נמצא');
      return { ...item, id: item.id };
    }
    return this.tx(() => {
      const id = Number(this.q("INSERT INTO recurring(name,amount,kind,account_id,day_of_month,interval_months,anchor_month,calendar,hebrew_month,hebrew_year,tolerance_pct,grace_days,active,start_date,end_date,auto,reviewed) VALUES('',0,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(...vals).lastInsertRowid);
      this.q('UPDATE recurring SET sealed=? WHERE id=?').run(seal(id), id);
      return { ...item, id };
    });
  }
  getRecurring(id: number): RecurringItem | null {
    const r = this.openRow('recurring', this.q('SELECT * FROM recurring WHERE id=?').get(id) as Row | undefined);
    return r ? this.rowToItem(r) : null;
  }
  /** מחיקה. הוראה שזוהתה אוטומטית נרשמת כ"נדחתה" כדי שלא תוצע שוב */
  deleteRecurring(id: number): boolean {
    const it = this.getRecurring(id);
    if (it?.autoKey) this.dismiss(it.autoKey);
    return this.db.prepare('DELETE FROM recurring WHERE id=?').run(id).changes > 0;
  }
  approveAllAuto(): number {
    return Number(this.db.prepare('UPDATE recurring SET reviewed=1 WHERE reviewed=0').run().changes);
  }
  getDismissed(): Set<string> {
    const raw = this.getKv('dismissed_patterns');
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  }
  dismiss(key: string): void {
    const d = this.getDismissed();
    d.add(key);
    this.setKv('dismissed_patterns', JSON.stringify([...d]));
  }

  /** מוחק את רשימת ההצעות שנדחו, כדי שיוצעו שוב. מחזיר כמה היו */
  clearDismissed(): number {
    const n = this.getDismissed().size;
    this.setKv('dismissed_patterns', '[]');
    return n;
  }
  /** מועדים של הוראות קבועות שסומנו ידנית כטופלו, בפורמט "מזהה|תאריך" */
  settledOccurrences(): Set<string> {
    const raw = this.getKv('settled_occurrences');
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  }
  settleOccurrence(key: string, on: boolean, keepSince: ISODate): void {
    const all = this.settledOccurrences();
    if (on) all.add(key); else all.delete(key);
    this.setKv('settled_occurrences', JSON.stringify([...all].filter((k) => k.split('|')[1]! >= keepSince)));
  }

  // ---------- סטטוס מקורות ----------
  markAttempt(sourceId: string, atIso: string) {
    this.db.prepare('INSERT INTO source_status(source_id,last_attempt_at) VALUES(?,?) ON CONFLICT(source_id) DO UPDATE SET last_attempt_at=excluded.last_attempt_at').run(sourceId, atIso);
  }
  markSuccess(sourceId: string, atIso: string, durationMs: number) {
    this.db.prepare('INSERT INTO source_status(source_id,last_attempt_at,last_success_at,last_error,last_duration_ms) VALUES(?,?,?,NULL,?) ON CONFLICT(source_id) DO UPDATE SET last_attempt_at=excluded.last_attempt_at,last_success_at=excluded.last_success_at,last_error=NULL,last_duration_ms=excluded.last_duration_ms').run(sourceId, atIso, atIso, durationMs);
  }
  markFailure(sourceId: string, atIso: string, error: string, durationMs: number) {
    this.db.prepare('INSERT INTO source_status(source_id,last_attempt_at,last_error,last_duration_ms) VALUES(?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET last_attempt_at=excluded.last_attempt_at,last_error=excluded.last_error,last_duration_ms=excluded.last_duration_ms').run(sourceId, atIso, error, durationMs);
  }
  /** יומן ניסיונות איסוף (להבנת דפוסי כשל לאורך זמן) */
  logAttempt(sourceId: string, atIso: string, ok: boolean, errorType: string | null, durationMs: number): void {
    this.db.prepare('INSERT INTO source_log(source_id,at,ok,error_type,duration_ms) VALUES(?,?,?,?,?)').run(sourceId, atIso, ok ? 1 : 0, errorType, durationMs);
    this.db.prepare('DELETE FROM source_log WHERE source_id=? AND id NOT IN (SELECT id FROM source_log WHERE source_id=? ORDER BY id DESC LIMIT 200)').run(sourceId, sourceId);
  }
  recentAttempts(sourceId: string, limit = 14): Array<{ at: string; ok: boolean; errorType: string | null; durationMs: number }> {
    return (this.q('SELECT at, ok, error_type, duration_ms FROM source_log WHERE source_id=? ORDER BY id DESC LIMIT ?').all(sourceId, limit) as Array<Record<string, unknown>>)
      .map((r) => ({ at: r.at as string, ok: !!r.ok, errorType: (r.error_type as string) ?? null, durationMs: (r.duration_ms as number) ?? 0 })).reverse();
  }

  listSourceStatus(): SourceStatusRow[] {
    return (this.q('SELECT * FROM source_status').all() as Array<Record<string, unknown>>).map((r) => ({
      sourceId: r.source_id as string, lastAttemptAt: (r.last_attempt_at as string) ?? null, lastSuccessAt: (r.last_success_at as string) ?? null,
      lastError: (r.last_error as string) ?? null, lastDurationMs: (r.last_duration_ms as number) ?? null,
    }));
  }

  // ---------- התראות ----------
  getAlertState(key: string): AlertRow | null {
    const r = this.openRow('alert_state', this.q('SELECT * FROM alert_state WHERE key=?').get(key) as Row | undefined);
    return r ? this.rowToAlert(r as Record<string, string>) : null;
  }
  private rowToAlert(r: Record<string, string>): AlertRow {
    return { key: r.key!, kind: r.kind as Finding['kind'], severity: r.severity as Finding['severity'], title: r.title!, body: r.body!, fingerprint: r.fingerprint!, firstSeen: r.first_seen!, lastSeen: r.last_seen!, lastNotified: r.last_notified ?? null, resolvedAt: r.resolved_at ?? null, dismissedFingerprint: r.dismissed_fingerprint ?? null };
  }
  listAlerts(activeOnly: boolean): AlertRow[] {
    const sql = activeOnly ? 'SELECT * FROM alert_state WHERE resolved_at IS NULL ORDER BY first_seen' : 'SELECT * FROM alert_state ORDER BY last_seen DESC LIMIT 100';
    return this.openRows('alert_state', this.q(sql).all() as Row[]).map((r) => this.rowToAlert(r as Record<string, string>));
  }
  upsertAlert(f: Finding, nowIso: string, notified: boolean) {
    const prev = this.getAlertState(f.key);
    const open = prev && !prev.resolvedAt ? prev : null; // התראה שנסגרה וחזרה מתחילה מחדש
    this.writeAlert({
      ...f, firstSeen: open?.firstSeen ?? nowIso, lastSeen: nowIso, lastNotified: notified ? nowIso : prev?.lastNotified ?? null, resolvedAt: null,
      dismissedFingerprint: open?.fingerprint === f.fingerprint ? open.dismissedFingerprint : null,
    });
  }
  private writeAlert(a: AlertRow): void {
    const sealed = this.sealRow('alert_state', { key: a.key, severity: a.severity, title: a.title, body: a.body, fingerprint: a.fingerprint, dismissed_fingerprint: a.dismissedFingerprint });
    this.q('INSERT OR REPLACE INTO alert_state(key,kind,first_seen,last_seen,last_notified,resolved_at,sealed) VALUES(?,?,?,?,?,?,?)').run(a.key, a.kind, a.firstSeen, a.lastSeen, a.lastNotified, a.resolvedAt, sealed);
  }
  ignoreAlert(key: string): boolean {
    const a = this.getAlertState(key);
    if (!a || a.resolvedAt) return false;
    this.writeAlert({ ...a, dismissedFingerprint: a.fingerprint });
    return true;
  }
  /** מבטל "התעלמות": ההתראה חוזרת לרשימה ולהודעות */
  unignoreAlert(key: string): boolean {
    const a = this.getAlertState(key);
    if (!a?.dismissedFingerprint) return false;
    this.writeAlert({ ...a, dismissedFingerprint: null });
    return true;
  }
  resolveMissing(activeKeys: string[], nowIso: string): string[] {
    const open = this.listAlerts(true).filter((a) => !activeKeys.includes(a.key));
    for (const a of open) this.writeAlert({ ...a, resolvedAt: nowIso, dismissedFingerprint: null });
    return open.map((a) => a.title);
  }

  /** כרטיסים שזוהו תחת כניסה אחת של חברת אשראי (4 ספרות אחרונות + מספר תנועות) */
  listCardRefs(sourceId: string): Array<{ ref: string; count: number }> {
    return (this.db.prepare('SELECT account_ref AS ref, COUNT(*) AS count FROM txns WHERE source_id=? GROUP BY account_ref ORDER BY account_ref').all(sourceId) as Array<{ ref: string; count: number }>);
  }

  /** מחיקת כל הנתונים של מקור שהוסר */
  deleteSourceData(sourceId: string): void {
    this.db.prepare('DELETE FROM txns WHERE source_id=?').run(sourceId);
    this.db.prepare('DELETE FROM source_status WHERE source_id=?').run(sourceId);
    this.db.prepare('DELETE FROM balances WHERE account_id=?').run(sourceId);
    this.db.prepare('DELETE FROM balance_history WHERE account_id=?').run(sourceId);
    this.db.prepare('DELETE FROM source_log WHERE source_id=?').run(sourceId);
    this.db.prepare('DELETE FROM card_charge_overrides WHERE source_id=? OR funding_account=?').run(sourceId, sourceId);
    for (const k of ['balance_anchor', 'history_ok', 'failure_url', 'bank_accounts']) this.db.prepare('DELETE FROM kv WHERE k=?').run(`${k}:${sourceId}`);
    for (const t of FORECAST_TABLES) this.forget(t, sourceId);
  }

  // ---------- ריצות ו-kv ----------
  startRun(trigger: string, atIso: string): number {
    return Number(this.db.prepare('INSERT INTO runs(started_at,trigger) VALUES(?,?)').run(atIso, trigger).lastInsertRowid);
  }
  finishRun(id: number, atIso: string, ok: boolean, summary: unknown) {
    this.q('UPDATE runs SET finished_at=?, ok=?, sealed=? WHERE id=?').run(atIso, ok ? 1 : 0, this.sealRow('runs', { id, summary: JSON.stringify(summary) }), id);
  }
  listRuns(limit = 15): Array<{ id: number; startedAt: string; finishedAt: string | null; trigger: string; ok: boolean | null; summary: unknown }> {
    // ריצה שעוד לא הסתיימה היא שורה בלי תוכן מוצפן
    return (this.q('SELECT * FROM runs ORDER BY id DESC LIMIT ?').all(limit) as Row[]).map((r) => (r.sealed ? this.openRow('runs', r) ?? r : r)).map((r) => ({
      id: r.id as number, startedAt: r.started_at as string, finishedAt: (r.finished_at as string) ?? null, trigger: r.trigger as string,
      ok: r.ok === null || r.ok === undefined ? null : !!r.ok, summary: r.summary ? JSON.parse(r.summary as string) : null,
    }));
  }
  lastRunStartedAt(): string | null {
    const r = this.db.prepare("SELECT started_at FROM runs WHERE trigger NOT IN ('pre-debit','manual-failed','manual-one') ORDER BY id DESC LIMIT 1").get() as { started_at: string } | undefined;
    return r?.started_at ?? null;
  }
  /** אחרי שהמשתמש עדכן פרטי התחברות – מאפשרים לנסות שוב */
  clearSourceError(sourceId: string): void {
    this.db.prepare('UPDATE source_status SET last_error=NULL WHERE source_id=?').run(sourceId);
  }
  lastSuccessfulRun(): string | null {
    const r = this.db.prepare("SELECT finished_at FROM runs WHERE ok=1 AND trigger NOT IN ('pre-debit','manual-failed','manual-one') ORDER BY id DESC LIMIT 1").get() as { finished_at: string } | undefined;
    return r?.finished_at ?? null;
  }
  getKv(k: string): string | null {
    const v = (this.q('SELECT v FROM kv WHERE k=?').get(k) as { v: string | Uint8Array | null } | undefined)?.v ?? null;
    if (PLAIN_KV.has(k)) return v as string | null;
    const vault = this.need();
    if (v === null) return null;
    try { const text = vault.open(`kv:${k}`, v as Uint8Array).toString('utf8'); this.bad.delete(`kv|${k}`); return text; }
    catch { this.report('kv', k, null); return null; }
  }
  setKv(k: string, v: string) {
    this.q('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, PLAIN_KV.has(k) ? v : this.need().seal(`kv:${k}`, v));
  }
}
