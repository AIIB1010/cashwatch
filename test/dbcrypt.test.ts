import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { computeAnalysis } from '../src/app.ts';
import { configSchema } from '../src/config.ts';
import { needsStrongerWrap, passFilePath, unwrapWithPassphrase, Vault, wrapWithPassphrase } from '../src/crypto.ts';
import { BACKUP_NAME, LockedError, Store } from '../src/db.ts';
import { openSettings, Settings } from '../src/settings.ts';
import type { Txn } from '../src/types.ts';

const KEY = Buffer.alloc(32, 3);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cw-enc-'));
const SECRETS = ['SHOP-ALPHA', 'MEMO-BETA', 'LOAN-GAMMA', 'ALERT-DELTA', 'RUN-EPSILON', 'https://bank.example/ZETA', '4321.75'];
const txn = (date: string, amount: number, description: string): Omit<Txn, 'id' | 'sourceId'> => ({ accountRef: 'b1', date, processedDate: date, amount, description, memo: 'MEMO-BETA', status: 'completed', category: 'קניות', originalAmount: amount });

/** מסד כפי שגרסה 1.5.23 יצרה: אותן טבלאות, ערכים גלויים, user_version=0 */
function legacyDb(file: string): void {
  new Store(file).close();
  const db = new DatabaseSync(file);
  for (const t of ['balances', 'balance_history', 'txns', 'recurring', 'alert_state', 'runs', 'card_charge_overrides']) db.exec(`ALTER TABLE ${t} DROP COLUMN sealed`);
  db.exec(`
    INSERT INTO balances VALUES('b1','LABEL',4321.75,'2026-12-01T00:00:00Z');
    INSERT INTO balance_history VALUES('b1','2026-12-01T00:00:00Z',4321.75);
    INSERT INTO txns(id,source_id,kind,account_ref,date,processed_date,amount,description,memo,status,original_amount,installment_no) VALUES('abc#1','b1','bank','b1','2026-12-01','2026-12-01',-55.1,'SHOP-ALPHA','MEMO-BETA','completed',-55.1,2),('abc#2','b1','bank','b1','2026-12-02','2026-12-02',-0.1,'SHOP-ALPHA',NULL,'pending',NULL,NULL);
    INSERT INTO recurring(name,kind,account_id,amount,day_of_month,match,note,auto_key) VALUES('LOAN-GAMMA','expense','b1',900,5,NULL,'','k1');
    INSERT INTO alert_state VALUES('low','low-balance','critical','ALERT-DELTA','b','fp','2026-12-01','2026-12-02','2026-12-02',NULL,'fp');
    INSERT INTO runs(started_at,finished_at,trigger,ok,summary) VALUES('2026-12-01','2026-12-01','auto',1,'{"x":"RUN-EPSILON"}'),('2026-12-02',NULL,'auto',NULL,NULL);
    INSERT INTO card_charge_overrides VALUES('c1','b1','2026-12-02',-12345,'2026-12-02','paid');
    INSERT INTO kv VALUES('failure_url:b1','https://bank.example/ZETA'),('config','{}'),('dismissed_patterns','["p1"]');`);
  db.close();
}
const check = (s: Store) => {
  assert.deepEqual(s.getBalance('b1'), { balance: 4321.75, at: '2026-12-01T00:00:00Z' });
  assert.equal(s.balanceHistory('b1', '2026-01-01')[0]!.balance, 4321.75);
  const t = s.queryTxns({});
  assert.deepEqual(t.map((x) => [x.date, x.amount, x.description, x.memo, x.installmentNo]), [['2026-12-02', -0.1, 'SHOP-ALPHA', '', null], ['2026-12-01', -55.1, 'SHOP-ALPHA', 'MEMO-BETA', 2]]);
  assert.deepEqual(s.listRecurring().map((r) => [r.id, r.name, r.amount, r.match, r.autoKey]), [[1, 'LOAN-GAMMA', 900, null, 'k1']]);
  const a = s.getAlertState('low')!;
  assert.deepEqual([a.title, a.severity, a.fingerprint, a.dismissedFingerprint, a.lastNotified], ['ALERT-DELTA', 'critical', 'fp', 'fp', '2026-12-02']);
  assert.deepEqual(s.listRuns().map((r) => r.summary), [null, { x: 'RUN-EPSILON' }]);
  assert.deepEqual([...s.confirmedCardChargeKeys()], ['c1|b1|2026-12-02|-12345']);
  assert.equal(s.unconfirmCardCharge('c1', 'b1', '2026-12-02', -123.45), true);
  assert.equal(s.getKv('failure_url:b1'), 'https://bank.example/ZETA');
  assert.deepEqual([...s.getDismissed()], ['p1']);
};
const leaks = (dir: string) => fs.readdirSync(dir).flatMap((f) => { const b = fs.readFileSync(path.join(dir, f)); return SECRETS.filter((x) => b.includes(x)).map((x) => `${f}: ${x}`); });

test('המרה ממסד ישן: כל הנתונים נשמרים, ואין טקסט גלוי במסד, ב-WAL ובגיבוי', () => {
  const dir = tmp(), file = path.join(dir, 'cashwatch.db');
  legacyDb(file);
  assert.ok(leaks(dir).length >= 5, 'לפני ההמרה הנתונים גלויים');
  const s = new Store(file, KEY);
  assert.deepEqual(leaks(dir), [], 'גם בזמן שהמסד פתוח');
  assert.equal(s.getKv('cleanup_pending'), null);
  assert.match(s.notices.join('\n'), /הוצפנו/);
  check(s);
  s.replaceTxns('b1', 'bank', '2026-01-01', [txn('2026-12-03', -4321.75, 'SHOP-ALPHA')]);
  s.setKv('failure_url:b1', 'https://bank.example/ZETA');
  assert.deepEqual(leaks(dir), [], 'גם כתיבות חדשות ב-WAL מוצפנות');
  // הגיבוי נפתח ומכיל את המצב המקורי
  const restored = path.join(dir, 'restored.db');
  fs.writeFileSync(restored, s.openFile(path.join(dir, BACKUP_NAME)));
  s.close();
  const old = new DatabaseSync(restored);
  assert.equal((old.prepare("SELECT description d FROM txns WHERE id='abc#1'").get() as { d: string }).d, 'SHOP-ALPHA');
  old.close();
  const again = new Store(file, KEY);
  assert.equal(again.queryTxns({})[0]!.amount, -4321.75);
  again.close();
});

test('המרה שנכשלת באמצע: שום דבר לא משתנה, והניסיון הבא מצליח', () => {
  for (const failAt of ['txns', 'recurring', 'kv']) {
    const dir = tmp(), file = path.join(dir, 'cashwatch.db');
    legacyDb(file);
    assert.throws(() => new Store(file, KEY, { onRow: (t) => { if (t === failAt) throw new Error('crash'); } }), /שום נתון לא שונה/);
    const raw = new DatabaseSync(file);
    assert.equal((raw.prepare("SELECT description d FROM txns WHERE id='abc#1'").get() as { d: string }).d, 'SHOP-ALPHA');
    assert.equal((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 0);
    raw.close();
    const s = new Store(file, KEY);
    check(s);
    s.close();
  }
});

test('ניקוי שנכשל אחרי ההמרה: הנתונים תקינים, והניקוי מושלם בהפעלה הבאה', () => {
  const dir = tmp(), file = path.join(dir, 'cashwatch.db');
  legacyDb(file);
  const s = new Store(file, KEY, { vacuum: () => { throw new Error('disk full'); } });
  assert.match(s.notices.join('\n'), /לא הושלם/);
  assert.equal(s.getKv('cleanup_pending'), '1');
  check(s);
  s.close();
  const again = new Store(file, KEY);
  assert.equal(again.getKv('cleanup_pending'), null);
  assert.deepEqual(leaks(dir), []);
  again.close();
});

test('אין מקום בדיסק או מסד פגום: לא מתחילים להמיר, והקובץ לא משתנה', () => {
  const dir = tmp(), file = path.join(dir, 'cashwatch.db');
  legacyDb(file);
  assert.throws(() => new Store(file, KEY, { freeBytes: () => 1000 }), /אין מספיק מקום/);
  assert.ok(!fs.existsSync(path.join(dir, BACKUP_NAME)));
  assert.ok(leaks(dir).length > 0);

  const db = new DatabaseSync(file);
  const ins = db.prepare("INSERT INTO txns(id,source_id,kind,account_ref,date,processed_date,amount,description,status) VALUES(?,'b1','bank','b1','2026-01-01','2026-01-01',1,?,'completed')");
  for (let i = 0; i < 400; i++) ins.run(`x${i}#1`, 'y'.repeat(100));
  const page = (db.prepare("SELECT rootpage p FROM sqlite_schema WHERE name='ix_txn'").get() as { p: number }).p;
  const size = (db.prepare('PRAGMA page_size').get() as { page_size: number }).page_size;
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();
  const fd = fs.openSync(file, 'r+');
  fs.writeSync(fd, Buffer.alloc(200, 0xff), 0, 200, (page - 1) * size + 8);
  fs.closeSync(fd);
  const before = fs.readFileSync(file);
  assert.throws(() => new Store(file, KEY), /פגום|malformed/);
  assert.ok(fs.readFileSync(file).equals(before));
});

test('מפתח שגוי או חסר: שגיאה ברורה, ולא נוצר מפתח חדש', () => {
  const dir = tmp();
  const opts = { dataDir: dir, configPath: path.join(dir, 'x.yaml'), secretsPath: path.join(dir, 'y.yaml') };
  const a = openSettings(opts);
  a.settings.updateSecrets((s) => { s.sources.b1 = { password: 'p' }; });
  a.store.close();
  assert.throws(() => new Store(path.join(dir, 'cashwatch.db'), Buffer.alloc(32, 9)), /לא מתאים/);
  const names = fs.readdirSync(dir).filter((f) => f.startsWith('.keyfile'));
  assert.ok(names.length);
  for (const f of names) fs.renameSync(path.join(dir, f), path.join(dir, `moved-${f}`));
  assert.throws(() => openSettings(opts), /חסר קובץ מפתח/);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('.keyfile')), []);
  for (const f of names) fs.renameSync(path.join(dir, `moved-${f}`), path.join(dir, f));
  const b = openSettings(opts);
  assert.equal(b.settings.secrets.sources.b1!.password, 'p');
  b.store.close();
});

test('מסד מגרסה חדשה יותר לא נפתח', () => {
  const dir = tmp(), file = path.join(dir, 'a.db');
  new Store(file, KEY).close();
  const db = new DatabaseSync(file); db.exec('PRAGMA user_version = 99'); db.close();
  assert.throws(() => new Store(file, KEY), /חדשה יותר/);
});

test('שורה פגומה, מועתקת או עם שדה גלוי ששונה: מדולגת, לא נמחקת, ומופיעה התראה; איסוף חדש מתקן', () => {
  const store = new Store(':memory:', KEY);
  const config = configSchema.parse({ banks: [{ id: 'b1', provider: 'leumi', label: 'לאומי' }] });
  const today = new Date().toISOString().slice(0, 10);
  const rows = Array.from({ length: 5 }, (_, i) => txn(today, -(i + 1), `t${i}`));
  store.replaceTxns('b1', 'bank', '2026-01-01', rows);
  const ids = store.queryTxns({}).map((t) => t.id);
  const db = store.db;
  db.prepare('UPDATE txns SET sealed=? WHERE id=?').run(Buffer.alloc(60, 1), ids[0]!);
  db.prepare('UPDATE txns SET sealed=(SELECT sealed FROM txns WHERE id=?) WHERE id=?').run(ids[4]!, ids[1]!);
  db.prepare("UPDATE txns SET status='pending' WHERE id=?").run(ids[2]!);
  db.prepare('UPDATE txns SET sealed=NULL, amount=999999 WHERE id=?').run(ids[3]!);
  const ctx = { config, store, dataDir: '', log: () => {} } as any;
  assert.equal(store.getTxns('bank', '2026-01-01').length, 1);
  const f = computeAnalysis(ctx).findings.find((x) => x.kind === 'data-integrity')!;
  assert.equal(f.severity, 'critical');
  assert.match(f.title, /4 רשומות של לאומי/);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM txns').get() as { n: number }).n, 5, 'שום שורה לא נמחקה');
  assert.ok(!store.notices.join('\n').includes('t0'), 'אין תוכן ביומן');
  store.replaceTxns('b1', 'bank', '2026-01-01', rows);
  assert.equal(computeAnalysis(ctx).findings.some((x) => x.kind === 'data-integrity'), false);
  store.close();
});

test('Vault: גרסת פורמט לא מוכרת, הקשר אחר ושינוי ביט נדחים; אותו תוכן מוצפן אחרת בכל פעם', () => {
  const v = new Vault(KEY);
  const a = v.seal('ctx', 'שלום'), b = v.seal('ctx', 'שלום');
  assert.ok(!a.equals(b));
  assert.equal(v.open('ctx', a).toString(), 'שלום');
  assert.throws(() => v.open('other', a));
  const ver = Buffer.from(a); ver[0] = 2;
  assert.throws(() => v.open('ctx', ver), /גרסת הצפנה לא מוכרת/);
  const flip = Buffer.from(a); flip[flip.length - 1]! ^= 1;
  assert.throws(() => v.open('ctx', flip));
  assert.throws(() => v.open('ctx', a.subarray(0, 20)));
});

test('נעול: כל קריאת נתונים נזרקת, והמטמון לא מחזיר נתונים אחרי סגירה', () => {
  const s = new Store(':memory:');
  assert.throws(() => s.getTxns('bank', '2026-01-01'), LockedError);
  assert.throws(() => s.listRecurring(), LockedError);
  assert.throws(() => s.setKv('failure_url:x', 'u'), LockedError);
  assert.equal(s.getKv('config'), null);
  s.close();
});

test('מטמון: כתיבה מחיבור אחר, כתיבה עצמית ו-VACUUM לא משאירים נתונים ישנים', () => {
  const dir = tmp(), file = path.join(dir, 'a.db');
  const a = new Store(file, KEY), b = new Store(file, KEY);
  a.replaceTxns('b1', 'bank', '2026-01-01', [txn('2026-12-01', -1, 'one')]);
  assert.equal(a.getTxns('bank', '2026-01-01').length, 1);
  assert.equal(a.getTxns('bank', '2026-12-02').length, 0, 'חלון צר מתוך המטמון');
  assert.equal(a.getTxns('bank', '2025-01-01').length, 1);
  b.replaceTxns('b1', 'bank', '2026-01-01', [txn('2026-12-01', -1, 'one'), txn('2026-12-02', -2, 'two')]);
  assert.equal(a.getTxns('bank', '2026-01-01').length, 2, 'כתיבה מחיבור אחר');
  b.db.exec('VACUUM');
  assert.equal(a.getTxns('bank', '2026-01-01').length, 2);
  a.replaceTxns('b1', 'bank', '2026-01-01', [txn('2026-12-01', -3, 'three')]);
  assert.deepEqual(a.getTxns('bank', '2026-01-01').map((t) => t.amount), [-3], 'כתיבה עצמית');
  assert.deepEqual(b.getTxns('bank', '2026-01-01').map((t) => t.amount), [-3]);
  a.close(); b.close();
});

test('מחיקת מקור מוחקת גם את הרשומות הנלוות שלו', () => {
  const s = new Store(':memory:', KEY);
  s.setAnchor('b1', 5, '2026-01-01'); s.setKv('failure_url:b1', 'u'); s.setKv('failure_url:b2', 'keep'); s.confirmCardCharge('c1', 'b1', '2026-01-01', -5, 'now');
  s.deleteSourceData('b1');
  assert.equal(s.getAnchor('b1'), null);
  assert.equal(s.getKv('failure_url:b1'), null);
  assert.equal(s.getKv('failure_url:b2'), 'keep');
  assert.equal(s.confirmedCardChargeKeys().size, 0);
  s.close();
});

test('נעילה: קובץ scrypt ישן משודרג בפתיחה, המרה רצה אחרי הפתיחה, ופרמטרים קיצוניים נדחים', async () => {
  const dir = tmp(), file = path.join(dir, 'cashwatch.db');
  legacyDb(file);
  fs.writeFileSync(passFilePath(dir), await wrapWithPassphrase(KEY, 'old-pass', { N: 2 ** 15, r: 8, p: 1 }));
  const store = new Store(file);
  const s = new Settings(store, dir, null);
  assert.ok(leaks(dir).length > 0, 'עוד לא הומר, כי אין מפתח');
  await s.unlock('old-pass');
  assert.deepEqual(leaks(dir), []);
  check(store);
  const upgraded = fs.readFileSync(passFilePath(dir), 'utf8');
  assert.equal(needsStrongerWrap(upgraded), false);
  assert.deepEqual(await unwrapWithPassphrase(upgraded, 'old-pass'), KEY);
  store.close();
  await assert.rejects(unwrapWithPassphrase(JSON.stringify({ ...JSON.parse(upgraded), N: 2 ** 24 }), 'x'), /פגום/);
  await assert.rejects(unwrapWithPassphrase('not json', 'x'), /פגום/);
});

test('ניחושי סיסמה: השהיה כפולה עד תקרה, וניחושים מקבילים לא עוקפים אותה', async () => {
  const dir = tmp();
  fs.writeFileSync(passFilePath(dir), await wrapWithPassphrase(KEY, 'right', { N: 2 ** 14, r: 8, p: 1 }));
  let now = 0;
  const s = new Settings(new Store(':memory:'), dir, null, () => now);
  const kinds = await Promise.all(Array.from({ length: 10 }, () => s.unlock('bad').catch((e: Error) => e.constructor.name)));
  assert.deepEqual(kinds.filter((k) => k === 'Error').length, 1, 'רק ניחוש אחד נבדק');
  for (let i = 0; i < 2; i++) await assert.rejects(s.unlock('bad'), /שגויה/);
  await assert.rejects(s.unlock('right'), /בעוד 1 שניות/);
  now += 1000;
  await assert.rejects(s.unlock('bad'), /שגויה/);
  await assert.rejects(s.unlock('right'), /בעוד 2 שניות/);
  for (let i = 0; i < 12; i++) { now += 300_000; await assert.rejects(s.unlock('bad'), /שגויה/); }
  await assert.rejects(s.unlock('right'), /בעוד 300 שניות/, 'תקרה של 5 דקות');
  now += 300_000;
  await s.unlock('right');
  assert.equal(s.locked, false);
  s.store.close();
});
