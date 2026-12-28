import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createContext } from '../src/app.ts';
import { applyBackup, autoBackup, AUTO_BACKUP_NAME, buildBackupData, decryptBackup, encryptBackup, readAutoBackup } from '../src/backup.ts';
import { Store, type StoreHooks } from '../src/db.ts';
import { MockScrapeProvider } from '../src/scrape/mock.ts';
import { createApp } from '../src/server.ts';
import { mintTicket } from '../src/session.ts';
import { Settings } from '../src/settings.ts';

const PASS = 'backup-pass-123';
const DAY = 86_400_000;
const mk = (fill: number, hooks: StoreHooks = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-bak-'));
  return new Settings(new Store(path.join(dir, 'cashwatch.db'), undefined, hooks), dir, Buffer.alloc(32, fill));
};
const txn = (date: string, amount: number, description: string) => ({ accountRef: 'b1', date, processedDate: date, amount, description, memo: 'הערה', status: 'completed' as const, originalAmount: amount, identifier: 12345 as unknown as string });
function fill(s: Settings) {
  s.updateConfig((c) => { c.banks.push({ id: 'b1', provider: 'leumi', label: 'לאומי', alertBelow: 5, overdraftLimit: 0 }); c.cards.push({ id: 'c1', provider: 'max', label: 'מקס', fundingAccount: 'b1', cardOverrides: {} }); c.update.repo = 'x/from-file'; });
  s.updateSecrets((x) => { x.sources.b1 = { password: 'BANKPASS' }; x.smtpPassword = 'MAIL'; x.dashboardPassword = 'old-dash'; });
  const st = s.store;
  st.setBalance('b1', 'לאומי', 1234.56, '2026-12-01T00:00:00Z');
  st.replaceTxns('b1', 'bank', '2026-01-01', [txn('2026-12-01', -10.5, 'סופר'), txn('2026-12-01', -10.5, 'סופר'), txn('2026-12-05', 900, 'משכורת')]);
  st.saveRecurring({ name: 'שכירות', kind: 'expense', accountId: 'b1', amount: 4000, dayOfMonth: 1, intervalMonths: 1, anchorMonth: null, match: 'שכירות', tolerancePct: 10, graceDays: 3, active: true, startDate: null, endDate: null, note: '', auto: true, autoKey: 'k', reviewed: true });
  st.upsertAlert({ key: 'a', kind: 'low-balance', severity: 'warning', title: 'T', body: 'B', fingerprint: 'f' }, '2026-12-01T00:00:00Z', true);
  st.confirmCardCharge('c1', 'b1', '2026-12-02', -55.1, 'now');
  st.finishRun(st.startRun('auto', '2026-12-01'), '2026-12-01', true, { n: 1 });
  st.startRun('auto', '2026-12-02');
  st.markFailure('b1', '2026-12-02', 'INVALID_PASSWORD', 5);
  st.logAttempt('b1', '2026-12-02', false, 'INVALID_PASSWORD', 5.5);
  st.setAnchor('b1', 77, '2026-12-01'); st.dismiss('p1');
}
const snapshot = (s: Settings) => { const d = buildBackupData(s); return { ...d, exportDate: '' }; };

test('הלוך ושוב למחשב עם מפתח אחר: כל הנתונים חוזרים, ומה ששייך למחשב נשאר שלו', async () => {
  const a = mk(1), b = mk(2);
  fill(a);
  a.store.setKv('api_token_hash', 'TOKENHASH');
  const content = await encryptBackup(buildBackupData(a), PASS);
  for (const s of ['BANKPASS', 'סופר', 'MAIL', 'leumi', '1234.56', 'TOKENHASH']) assert.ok(!content.includes(s), s);
  const plain = JSON.stringify(await decryptBackup(content, PASS));
  assert.ok(plain.includes('BANKPASS') && !plain.includes('TOKENHASH') && !plain.includes('old-dash'));

  b.updateConfig((c) => { c.dashboard.port = 9999; c.banks.push({ id: 'zzz', provider: 'leumi', label: 'ישן', alertBelow: 0, overdraftLimit: 0 }); });
  b.updateSecrets((x) => { x.dashboardPassword = 'this-pc'; });
  b.store.replaceTxns('zzz', 'bank', '2020-01-01', [txn('2026-12-20', 1, 'יימחק')]);
  const repo = b.config.update.repo;
  applyBackup(b, await decryptBackup(content, PASS));

  assert.deepEqual(snapshot(b).tables, snapshot(a).tables);
  assert.deepEqual(snapshot(b).kv, snapshot(a).kv);
  assert.deepEqual(b.config.banks, a.config.banks);
  assert.equal(b.secrets.sources.b1!.password, 'BANKPASS');
  assert.equal(b.secrets.dashboardPassword, 'this-pc');
  assert.equal(b.config.dashboard.port, 9999);
  assert.equal(b.config.update.repo, repo);
  assert.equal(b.store.getBalance('b1')!.balance, 1234.56);
  assert.deepEqual([...b.store.confirmedCardChargeKeys()], ['c1|b1|2026-12-02|-5510']);
  assert.equal(b.store.unconfirmCardCharge('c1', 'b1', '2026-12-02', -55.1), true);
  assert.equal(b.store.listSourceStatus()[0]!.lastError, 'INVALID_PASSWORD', 'חסימת הניסיונות אחרי סיסמה שגויה נשמרת');
  // איסוף חוזר נותן אותם מזהים, ולכן אין כפילויות
  const ids = b.store.queryTxns({}).map((t) => t.id);
  b.store.replaceTxns('b1', 'bank', '2026-01-01', [txn('2026-12-01', -10.5, 'סופר'), txn('2026-12-01', -10.5, 'סופר'), txn('2026-12-05', 900, 'משכורת')]);
  assert.deepEqual(b.store.queryTxns({}).map((t) => t.id), ids);
  // הוראה חדשה לא דורסת מזהה ששוחזר
  assert.ok(b.store.saveRecurring({ ...b.store.listRecurring()[0]!, id: undefined }).id > 1);
  // נשמר בדיסק ונפתח מחדש במפתח של המחשב הזה
  b.store.close();
  const again = new Settings(new Store(path.join(b.dataDir, 'cashwatch.db')), b.dataDir, Buffer.alloc(32, 2));
  assert.equal(again.secrets.sources.b1!.password, 'BANKPASS');
  again.store.close(); a.store.close();
});

test('כשל באמצע השחזור לא משנה כלום', async () => {
  const a = mk(1); fill(a);
  const data = buildBackupData(a);
  for (const failAt of ['balances', 'txns', 'source_log']) {
    const b = mk(2, { onRow: (t) => { if (t === failAt) throw new Error('disk full'); } });
    b.updateConfig((c) => { c.banks.push({ id: 'keep', provider: 'leumi', label: 'קיים', alertBelow: 0, overdraftLimit: 0 }); });
    b.updateSecrets((x) => { x.sources.keep = { password: 'KEEP' }; });
    b.store.replaceTxns('keep', 'bank', '2020-01-01', [txn('2026-12-20', 1, 'קיים')]);
    const before = snapshot(b);
    assert.throws(() => applyBackup(b, data), /לא השתנו.*disk full/);
    assert.deepEqual(snapshot(b), before);
    assert.equal(b.secrets.sources.keep!.password, 'KEEP');
    b.store.close();
  }
  a.store.close();
});

test('קובץ שגוי: סיסמה, קובץ זר, קטוע, ששונה, גרסה חדשה ונתונים לא תקינים', async () => {
  const a = mk(1); fill(a);
  const good = await encryptBackup(buildBackupData(a), PASS);
  await assert.rejects(decryptBackup(good, 'wrong-password'), /הסיסמה שגויה/);
  for (const bad of ['', 'hello', '{}', 'null', '[]', good.slice(0, -50), '{"format":"cashwatch-backup","version":1,"key":null,"data":"x"}']) await assert.rejects(decryptBackup(bad, PASS), /לא קובץ גיבוי/, bad.slice(0, 30));
  const f = JSON.parse(good);
  const raw = Buffer.from(f.data, 'base64'); raw[100]! ^= 1;
  await assert.rejects(decryptBackup(JSON.stringify({ ...f, data: raw.toString('base64') }), PASS), /פגום/);
  await assert.rejects(decryptBackup(JSON.stringify({ ...f, version: 2 }), PASS), /גרסה חדשה יותר/);
  await assert.rejects(decryptBackup(JSON.stringify({ ...f, key: { ...f.key, N: 2 ** 24 } }), PASS), /לא קובץ גיבוי/, 'פרמטרים שתוקעים את השרת');
  assert.deepEqual((await decryptBackup(`\uFEFF${good}\r\n`, PASS)).tables, buildBackupData(a).tables, 'BOM ושורה ריקה בסוף');
  await assert.rejects(encryptBackup(buildBackupData(a), 'short'), /קצרה/);

  const before = snapshot(a);
  const mut = (fn: (d: any) => void) => { const d = structuredClone(buildBackupData(a)); fn(d); return () => applyBackup(a, d); };
  assert.throws(mut((d) => { d.tables.txns[1].amount = null; }), /txns, שורה 2, שדה amount/);
  assert.throws(mut((d) => { d.tables.txns[0].date = '1/2/2026'; }), /שדה date/);
  assert.throws(mut((d) => { d.tables.txns[0].kind = 'x'; }), /שדה kind/);
  assert.throws(mut((d) => { d.tables.txns[0].amount = 'x'; }), /שדה amount/);
  assert.throws(mut((d) => { d.config.cards[0].fundingAccount = 'nope'; }), /חשבון בנק שלא קיים/);
  assert.deepEqual(snapshot(a), before);
  // גיבוי ישן בלי עמודה או טבלה חדשה, ועם עמודה לא מוכרת
  mut((d) => { for (const t of d.tables.recurring) { delete t.tolerance_pct; t.future = 1; } delete d.tables.source_log; })();
  assert.equal(a.store.listRecurring()[0]!.tolerancePct, 10);
  a.store.close();
});

test('רשומה פגומה עוצרת את הגיבוי, אלא אם המשתמש אישר לדלג', () => {
  const a = mk(1); fill(a);
  a.store.db.prepare('UPDATE txns SET sealed=? WHERE rowid=1').run(Buffer.alloc(60));
  assert.throws(() => buildBackupData(a), (e: any) => e.unreadable === 1);
  assert.equal(buildBackupData(a, { skipUnreadable: true }).tables.txns!.length, 2);
  a.store.close();
});

test('גיבוי אוטומטי: פעם ביום, מוצפן, לא נדרס ע"י מסד ריק או פגום, ומשחזר', async () => {
  const logs: string[] = [], log = (m: string) => { logs.push(m); };
  const a = mk(1), file = path.join(a.dataDir, AUTO_BACKUP_NAME), t0 = Date.now();
  assert.equal(await autoBackup(a, log, t0), false, 'אין מה לגבות');
  fill(a);
  assert.equal(await autoBackup(a, log, t0), true);
  assert.ok(!fs.readFileSync(file).includes('BANKPASS'));
  assert.equal(await autoBackup(a, log, t0 + DAY / 2), false);
  a.store.db.prepare('UPDATE txns SET sealed=? WHERE rowid=1').run(Buffer.alloc(60));
  assert.equal(await autoBackup(a, log, t0 + 2 * DAY), false);
  assert.match(logs.join('\n'), /הגיבוי הקודם נשאר/);
  assert.equal((await readAutoBackup(a))!.tables.txns!.length, 3);
  // קובץ המסד אבד, והמפתח נשאר
  a.store.close();
  for (const f of ['', '-wal', '-shm']) fs.rmSync(path.join(a.dataDir, `cashwatch.db${f}`), { force: true });
  const b = new Settings(new Store(path.join(a.dataDir, 'cashwatch.db')), a.dataDir, Buffer.alloc(32, 1));
  assert.equal(await autoBackup(b, log, t0 + 3 * DAY), false, 'מסד ריק לא דורס');
  applyBackup(b, (await readAutoBackup(b))!);
  assert.equal(b.store.queryTxns({}).length, 3);
  assert.equal(b.secrets.sources.b1!.password, 'BANKPASS');
  b.store.close();
  const other = mk(9);
  fs.copyFileSync(file, path.join(other.dataDir, AUTO_BACKUP_NAME));
  assert.equal(await readAutoBackup(other), null, 'מפתח אחר');
  other.store.close();
});

test('API: שמירה, בדיקה לפני החלפה ושחזור; נעול, CSRF וקובץ גדול נחסמים', async () => {
  const a = mk(1); fill(a);
  const ctx = createContext({ settings: a, store: a.store, provider: new MockScrapeProvider('2026-01-01'), dataDir: a.dataDir, log: () => {} });
  a.updateSecrets((x) => { delete x.dashboardPassword; });
  const server = createApp(ctx).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/backup`;
  const post = async (p: string, body: unknown, headers: Record<string, string> = { 'X-Requested-With': 'cashwatch' }) => { const r = await fetch(`${base}/${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: `CashWatch ${mintTicket(a.dataDir)}`, ...headers }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; };
  try {
    assert.equal((await post('export', { passphrase: 'short' })).status, 400);
    assert.equal((await post('export', { passphrase: PASS }, {})).status, 403);
    assert.equal((await post('export', { passphrase: PASS }, { 'X-Requested-With': 'cashwatch', authorization: 'none' })).status, 401, 'משתמש אחר במחשב לא מוציא סיסמאות');
    const out = await post('export', { passphrase: PASS });
    assert.match(out.body.fileName, /^cashwatch-backup-\d{4}-\d{2}-\d{2}\.enc$/);
    a.store.replaceTxns('b1', 'bank', '2026-01-01', [txn('2026-12-20', 1, 'חדש')]);
    const body = { content: out.body.content, passphrase: PASS };
    const info = await post('inspect', body);
    assert.deepEqual(info.body.file, { sources: 2, txns: 3, from: '2026-12-01', to: '2026-12-05', recurring: 1 });
    assert.equal(info.body.current.txns, 1);
    assert.equal(info.body.losesNewer, true);
    assert.equal(a.store.queryTxns({}).length, 1, 'בדיקה לא משנה כלום');
    assert.equal((await post('restore', { ...body, passphrase: 'nope' })).status, 400);
    assert.equal((await Promise.all([post('inspect', body), post('inspect', body)])).filter((r) => r.status === 409).length, 1, 'פעולה אחת בכל רגע');
    assert.equal((await post('restore', body)).status, 200);
    assert.equal(a.store.queryTxns({}).length, 3);
    assert.equal((await post('restore', {})).status, 400, 'אין גיבוי אוטומטי');
    assert.equal((await post('inspect', { content: 'x'.repeat(26 * 1024 * 1024) })).status, 413);
    a.store.db.prepare('UPDATE txns SET sealed=? WHERE rowid=(SELECT MIN(rowid) FROM txns)').run(Buffer.alloc(60));
    const partial = await post('export', { passphrase: PASS });
    assert.deepEqual([partial.status, partial.body.unreadable], [409, 1]);
    assert.equal((await post('export', { passphrase: PASS, skipUnreadable: true })).status, 200);
    await a.enablePassphrase('lock-pass-12345');
    const locked = { passphrase: PASS, skipUnreadable: true };
    assert.equal((await post('export', locked)).status, 403, 'נעילה פעילה: נדרש אימות מחדש');
    assert.equal((await post('export', { ...locked, lockPassphrase: 'lock-pass-12345' })).status, 200);
    for (let i = 0; i < 3; i++) assert.equal((await post('export', { ...locked, lockPassphrase: 'bad' })).status, 403);
    assert.equal((await post('export', { ...locked, lockPassphrase: 'lock-pass-12345' })).status, 429, 'ניחושים מואטים');
  } finally { server.close(); server.closeAllConnections(); a.store.close(); }
});
