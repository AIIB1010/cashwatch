import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { computeAnalysis, createContext, runDaily, type AppContext } from '../src/app.ts';
import { addDays, todayIn } from '../src/engine/dates.ts';
import { MockScrapeProvider } from '../src/scrape/mock.ts';
import type { ScrapeProvider } from '../src/scrape/types.ts';
import { createApp } from '../src/server.ts';
import { mintTicket } from '../src/session.ts';
import { openSettings } from '../src/settings.ts';

const today = todayIn('Asia/Jerusalem');
type Call = (method: string, url: string, body?: unknown) => Promise<{ status: number; json: any }>;

async function withServer(fn: (call: Call, ctx: AppContext, dir: string) => Promise<void>, provider: ScrapeProvider = new MockScrapeProvider(today)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-act-'));
  const { settings, store } = openSettings({ dataDir: dir, configPath: path.join(dir, 'none.yaml') });
  settings.updateConfig((c) => {
    c.banks = [{ id: 'poalim', provider: 'hapoalim', label: 'פועלים', alertBelow: 0, overdraftLimit: 0 }, { id: 'leumi', provider: 'leumi', label: 'לאומי', alertBelow: 0, overdraftLimit: 0 }];
    c.cards = [{ id: 'isracard-1', provider: 'isracard', label: 'ישראכרט', fundingAccount: 'poalim', cardOverrides: {} }];
    c.notifications.desktop.enabled = false;
  });
  settings.updateSecrets((s) => { for (const id of ['poalim', 'leumi', 'isracard-1']) s.sources[id] = { username: 'x', password: 'SECRET-PASS' }; });
  const ctx = createContext({ settings, store, provider, dataDir: dir, log: () => {}, fast: true, channels: [] });
  const server = createApp(ctx).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call: Call = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json', 'x-requested-with': 'cashwatch', authorization: `CashWatch ${mintTicket(dir)}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };
  try { await fn(call, ctx, dir); } finally { server.close(); store.close(); }
}
const item = (over: object = {}) => ({ name: 'הלוואה', kind: 'expense', accountId: 'leumi', amount: 700, dayOfMonth: Number(addDays(today, 3).slice(8)), ...over });
const idle = async (call: Call) => { for (let i = 0; i < 100 && (await call('GET', '/api/state')).json.running; i++) await new Promise((r) => setTimeout(r, 20)); };

test('תנועות: סינון, חיפוש, סכומים נפרדים לבנק ולכרטיס, ועמודים', async () => {
  await withServer(async (call, ctx) => {
    await runDaily(ctx, 'test');
    const all = (await call('GET', '/api/transactions')).json;
    assert.equal(all.count, all.totals.bank.count + all.totals.card.count);
    assert.ok(all.totals.bank.in > 0 && all.totals.card.out < 0);
    const q = async (p: string) => (await call('GET', `/api/transactions?${new URLSearchParams(Object.fromEntries(new URLSearchParams(p)))}`)).json;
    assert.equal((await q('q=שכר דירה')).count, 1);
    assert.equal((await q('q=₪4,200')).count, 1, 'חיפוש לפי סכום כמו שהוא מוצג');
    assert.equal((await q('source=cards&type=in')).count, 0);
    assert.ok((await q('type=pending')).transactions.every((t: any) => t.status === 'pending'));
    assert.equal((await q('source=poalim')).totals.card.count, 0);
    const [first, second] = [await q('limit=2'), await q('limit=2&offset=2')];
    assert.equal(first.count, all.count);
    assert.equal(new Set([...first.transactions, ...second.transactions].map((t: any) => t.id)).size, 4);
    const big = (await q('sort=big')).transactions.map((t: any) => Math.abs(t.amount));
    assert.deepEqual(big, [...big].sort((a, b) => b - a));
    // העסקאות של חיוב הן בדיוק אלה שהתחזית ספרה
    for (const c of computeAnalysis(ctx).analysis.cardCharges) {
      const r = await q(`source=${c.sourceId}&ref=${c.cardRef}&charge=${c.date}${c.estimated ? '&pending=1' : ''}`);
      assert.equal(r.count, c.txnCount);
      if (c.expectedAmount === undefined) assert.equal(Math.round(r.totals.card.out * 100), Math.round(c.amount * 100));
    }
    assert.deepEqual((await q('source=poalim')).transactions.filter((t: any) => t.cardCharge).map((t: any) => t.description), ['ישראכרט בע"מ'], 'שורת חיוב אשראי בבנק מסומנת, כדי שלא תיספר פעמיים כהוראה קבועה');
    const bad = await call('GET', '/api/transactions?from=2026-05-02&to=2026-05-01');
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /תאריך ההתחלה/);
    assert.equal((await call('GET', '/api/transactions?from=xx')).status, 400);
    assert.equal((await q('source=nope')).count, 0);
  });
});

test('תנועות: רק תנועה ששייכת להוראה קבועה מסומנת, והסימון יורד כשההוראה נמחקת', async () => {
  await withServer(async (call, ctx) => {
    const month = (n: number) => addDays(today, -30 * n);
    const row = (date: string, amount: number, description: string) => ({ accountRef: 'leumi', date, processedDate: date, amount, description, memo: '', status: 'completed' as const });
    ctx.store.replaceTxns('leumi', 'bank', '2020-01-01', [row(month(0), -700, 'הלוואה'), row(month(3), -710, 'הלוואה'), row(month(0), -900, 'הלוואה'), row(month(0), -700, 'מכולת'), row(month(0), 700, 'הלוואה'), row(addDays(today, -15), -700, 'הלוואה')]);
    const marked = async () => (await call('GET', '/api/transactions?source=leumi')).json.transactions.filter((t: any) => t.recurringId).map((t: any) => [t.recurringId, t.amount]);
    assert.deepEqual(await marked(), []);
    const { id } = (await call('POST', '/api/recurring', item({ dayOfMonth: Number(today.slice(8)), match: 'הלוואה' }))).json;
    assert.deepEqual(await marked(), [[id, -700], [id, -710]], 'לא סכום אחר, תיאור אחר, כיוון הפוך או יום רחוק');
    await call('DELETE', `/api/recurring/${id}`);
    assert.deepEqual(await marked(), []);
  });
});

test('ייצוא ל-Excel: עברית עם BOM, וטקסט מהבנק לא הופך לנוסחה', async () => {
  await withServer(async (call, ctx) => {
    ctx.store.replaceTxns('poalim', 'bank', '2020-01-01', [{ accountRef: 'poalim', date: today, processedDate: today, amount: -12.5, description: '=HYPERLINK("http://x","y")', memo: '+1', status: 'completed' }]);
    const r = (await call('GET', '/api/transactions/csv')).json;
    assert.ok(r.content.startsWith('\uFEFFתאריך,'));
    assert.ok(r.content.includes(`"'=HYPERLINK(""http://x"",""y"")",'+1,-12.5,סופית`), r.content);
    assert.match(r.fileName, /^cashwatch-\d{4}-\d{2}-\d{2}\.csv$/);
  });
});

test('הוראה קבועה: דילוג על מועד יוצא מהתחזית וחוזר בביטול, ותאריך סיום נשמר ונבדק', async () => {
  await withServer(async (call, ctx) => {
    await runDaily(ctx, 'test');
    const { id } = (await call('POST', '/api/recurring', item())).json;
    const events = async () => (await call('GET', '/api/state')).json.analysis.accounts.find((a: any) => a.accountId === 'leumi').events.filter((e: any) => e.ref === `r${id}`).map((e: any) => e.date);
    const before = await events();
    assert.ok(before.length);
    assert.equal((await call('POST', `/api/recurring/${id}/settle`, { date: before[0] })).status, 200);
    assert.deepEqual(await events(), before.slice(1));
    const occ = (await call('GET', '/api/state')).json.analysis.occurrences.find((o: any) => o.itemId === id && o.date === before[0]);
    assert.equal(occ.manual, true);
    await call('DELETE', `/api/recurring/${id}/settle`, { date: before[0] });
    assert.deepEqual(await events(), before);
    assert.equal((await call('POST', '/api/recurring/999/settle', { date: today })).status, 404);

    const ended = await call('PUT', `/api/recurring/${id}`, item({ endDate: addDays(today, 4) }));
    assert.equal(ended.json.endDate, addDays(today, 4));
    assert.equal((await events()).length, 1);
    const bad = await call('PUT', `/api/recurring/${id}`, item({ startDate: today, endDate: addDays(today, -1) }));
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /^עד תאריך: /);
  });
});

test('חיוב חסר שסומן כטופל לא מתריע, וסימון שנשאר לא מסתיר תנועה אמיתית', async () => {
  await withServer(async (call, ctx) => {
    await runDaily(ctx, 'test');
    const date = addDays(today, -6);
    const { id } = (await call('POST', '/api/recurring', item({ dayOfMonth: Number(date.slice(8)), match: 'לא קיים' }))).json;
    const missing = async () => (await call('GET', '/api/state')).json.alerts.some((a: any) => a.key === `expense-missing:${id}:${date}`);
    assert.equal(await missing(), true);
    await call('POST', `/api/recurring/${id}/settle`, { date });
    assert.equal(await missing(), false);
  });
});

test('התראה: התעלמות, החזרה והיסטוריה', async () => {
  await withServer(async (call, ctx) => {
    await call('POST', '/api/recurring', item({ amount: 90_000 }));
    await runDaily(ctx, 'test');
    const st = async () => (await call('GET', '/api/state')).json;
    const key = (await st()).alerts.find((a: any) => a.kind === 'low-balance').key;
    await call('POST', `/api/alerts/${encodeURIComponent(key)}/ignore`, {});
    assert.ok((await st()).ignoredAlerts.some((a: any) => a.key === key));
    assert.equal((await call('DELETE', `/api/alerts/${encodeURIComponent(key)}/ignore`, {})).status, 200);
    assert.ok((await st()).alerts.some((a: any) => a.key === key));
    assert.equal((await call('DELETE', '/api/alerts/none/ignore', {})).status, 404);
    ctx.store.upsertAlert(computeAnalysis(ctx).findings.find((f) => f.key === key)!, new Date().toISOString(), false);
    ctx.store.resolveMissing([], new Date().toISOString());
    assert.ok((await call('GET', '/api/alerts/history')).json.alerts.some((a: any) => a.key === key));
  });
});

test('מקור מושהה: לא נאסף בריצה רגילה ולא מתריע, אבל כן נאסף בבקשה מפורשת. עריכה לא מבטלת השהיה', async () => {
  await withServer(async (call, ctx) => {
    for (const id of ['leumi', 'isracard-1']) assert.equal((await call('PUT', `/api/settings/sources/${id}/paused`, { paused: true })).status, 200);
    ctx.store.markFailure('leumi', new Date().toISOString(), 'INVALID_PASSWORD: x', 1);
    const run = await runDaily(ctx, 'test');
    assert.deepEqual(run.sources.map((s) => s.sourceId), ['poalim']);
    assert.ok(!computeAnalysis(ctx).findings.some((f) => f.key === 'scrape-failed:leumi'));
    await call('PUT', '/api/settings/sources/isracard-1', { label: 'חדש', fundingAccount: 'poalim' });
    await call('PUT', '/api/settings/sources/leumi', { label: 'חדש', credentials: { username: 'a' } });
    assert.ok(ctx.config.cards[0]!.paused && ctx.config.banks[1]!.paused);
    assert.equal((await call('POST', '/api/run', { source: 'none' })).status, 404);
    const before = ctx.store.lastRunStartedAt();
    assert.equal((await call('POST', '/api/run', { source: 'leumi' })).status, 202);
    await idle(call);
    assert.ok(ctx.store.getBalance('leumi'));
    assert.equal(ctx.store.lastRunStartedAt(), before, 'רענון של מקור אחד לא דוחה את הבדיקה היומית');
  });
});

test('כמה חשבונות באותה כניסה: בחירה, החלפה בלי ערבוב נתונים, וחשבון שנעלם לא מוחלף בשקט באחר', async () => {
  const txn = (accountRef: string, amount: number) => ({ accountRef, date: today, processedDate: today, amount, description: `ת ${amount}`, memo: '', status: 'completed' as const });
  let numbers = ['12-111-1', '12-222-2'];
  const provider: ScrapeProvider = { scrape: async () => ({ ok: true, accounts: numbers.map((n, i) => ({ accountNumber: n, balance: 100 * (i + 1), txns: [txn(n, i + 1)] })) }) };
  await withServer(async (call, ctx) => {
    const refresh = async () => { await call('POST', '/api/settings/sources/leumi/test', {}); for (let i = 0; i < 100; i++) { await new Promise((r) => setTimeout(r, 20)); if ((await call('PUT', '/api/settings/sources/leumi/paused', { paused: false })).status === 200 && ctx.store.listSourceStatus().find((s) => s.sourceId === 'leumi')?.lastDurationMs != null) break; } await new Promise((r) => setTimeout(r, 60)); };
    await refresh();
    assert.equal(ctx.store.getBalance('leumi')!.balance, 100);
    const src = (await call('GET', '/api/settings')).json.sources.find((s: any) => s.id === 'leumi');
    assert.deepEqual(src.accounts, numbers);
    const saved = await call('PUT', '/api/settings/sources/leumi', { label: 'לאומי', accountNumber: '122222', credentials: { username: 'a' } });
    assert.equal(saved.json.switched, true);
    assert.equal(ctx.store.getBalance('leumi'), null);
    assert.equal(ctx.store.countTxnsSince('leumi', '2000-01-01'), 0);
    await refresh();
    assert.equal(ctx.store.getBalance('leumi')!.balance, 200);
    numbers = ['12-111-1'];
    await refresh();
    assert.equal(ctx.store.getBalance('leumi')!.balance, 200, 'הנתונים הקודמים נשארים');
    assert.match(ctx.store.listSourceStatus().find((s) => s.sourceId === 'leumi')!.lastError!, /לא הופיע בתשובת הבנק/);
  }, provider);
});

test('מחיקת בנק עם הוראות קבועות דורשת אישור מפורש', async () => {
  await withServer(async (call) => {
    await call('POST', '/api/recurring', item());
    const no = await call('DELETE', '/api/settings/sources/leumi', {});
    assert.equal(no.status, 409);
    assert.equal(no.json.recurring, 1);
    assert.equal((await call('DELETE', '/api/settings/sources/leumi', { withRecurring: true })).status, 200);
    assert.equal((await call('GET', '/api/state')).json.recurring.length, 0);
  });
});

test('ניתוק ערוץ מוחק את הסוד, הצעות שנדחו חוזרות, והיומן לא חושף סיסמאות', async () => {
  await withServer(async (call, ctx, dir) => {
    await call('PUT', '/api/settings/notifications', { email: { enabled: true, address: 'me@gmail.com', password: 'APP-PASS-123' }, whatsapp: { enabled: true, apiKey: 'pw_x12345' } });
    for (const c of ['email', 'whatsapp']) assert.equal((await call('DELETE', `/api/settings/notifications/${c}`, {})).status, 200);
    assert.equal(ctx.secrets.smtpPassword, undefined);
    assert.equal(ctx.secrets.pingwa, undefined);
    assert.equal((await call('GET', '/api/settings')).json.notifications.email.address, '');
    assert.equal((await call('DELETE', '/api/settings/notifications/desktop', {})).status, 400);

    ctx.store.dismiss('k1'); ctx.store.dismiss('k2');
    assert.equal((await call('GET', '/api/settings')).json.general.dismissedPatterns, 2);
    assert.equal((await call('DELETE', '/api/recurring/dismiss', {})).json.restored, 2);
    assert.equal(ctx.store.getDismissed().size, 0);

    assert.deepEqual((await call('GET', '/api/log')).json.lines, []);
    fs.writeFileSync(path.join(dir, 'cashwatch.log'), 'שורה SECRET-PASS\nשנייה\n');
    assert.deepEqual((await call('GET', '/api/log')).json.lines, ['שורה •••', 'שנייה']);
  });
});

test('One Zero: קוד ב-SMS הופך לטוקן שמור, וקוד שגוי או פג מוסבר', async () => {
  const provider: ScrapeProvider = { scrape: async () => ({ ok: true, accounts: [] }), requestOtp: async (phone) => async (code) => { if (code !== '123456') throw new Error('הבנק לא קיבל את הקוד'); return `TOKEN-${phone}`; } };
  await withServer(async (call, ctx) => {
    const { id } = (await call('POST', '/api/settings/sources', { kind: 'bank', provider: 'oneZero', credentials: { email: 'a@b.co', password: 'p', phoneNumber: '+972500000000' } })).json;
    const url = `/api/settings/sources/${id}/otp`;
    assert.equal((await call('POST', `${url}/verify`, { code: '123456' })).status, 410);
    assert.equal((await call('POST', url, {})).status, 200);
    assert.equal((await call('POST', `${url}/verify`, { code: 'abc' })).status, 400);
    assert.equal((await call('POST', `${url}/verify`, { code: '000000' })).status, 400);
    assert.equal((await call('POST', `${url}/verify`, { code: '123456' })).status, 200);
    assert.equal(ctx.secrets.sources[id]!.otpLongTermToken, 'TOKEN-+972500000000');
    assert.ok(!JSON.stringify((await call('GET', '/api/settings')).json).includes('TOKEN-'));
    assert.equal((await call('POST', '/api/settings/sources/leumi/otp', {})).status, 404);
  }, provider);
});
