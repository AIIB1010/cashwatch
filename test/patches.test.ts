import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { applyLibraryPatches, MIZRAHI_BALANCE_INFO_V2 } from '../src/scrape/patches.ts';
import { effectiveAmount } from '../src/scrape/amounts.ts';
import { analyze } from '../src/engine/analyze.ts';
import { addDays, localDate, todayIn } from '../src/engine/dates.ts';
import type { Txn } from '../src/types.ts';

const bankRequire = createRequire(createRequire(import.meta.url).resolve('israeli-bank-scrapers/package.json'));
const zone = 'Asia/Jerusalem';
const today = todayIn(zone);
const due = addDays(today, 7);
const loan = {
  shortCardNumber: '1111', merchantName: 'MAX', planName: 'הלוואה ברגע למולטי', planTypeId: 999,
  purchaseDate: addDays(today, -180), paymentDate: due, actualPaymentAmount: 250.25,
  originalAmount: 6000, originalCurrency: 'ILS', paymentCurrency: 376, comments: 'תשלום 7 מתוך 24',
};

// Exercise the installed scraper's entire fetchData pipeline with a simulated browser response.
async function maxRows(...rows: Record<string, unknown>[]): Promise<Txn[]> {
  applyLibraryPatches();
  const Max = bankRequire('./lib/scrapers/max.js').default;
  const scraper = new Max({ startDate: new Date(Date.now() - 86400000), futureMonthsToScrape: 1, combineInstallments: false });
  let delivered = false;
  scraper.page = { evaluate: async (_fn: unknown, url: string) => {
    if (!url.includes('getTransactionsAndGraphs')) return ['{}', 200];
    const transactions = delivered ? [] : rows;
    delivered = true;
    return [JSON.stringify({ result: { transactions } }), 200];
  } };
  const { accounts } = await scraper.fetchData();
  type Row = Parameters<typeof effectiveAmount>[0] & { date: string; processedDate: string; status: Txn['status']; description: string };
  return accounts[0].txns.map((row: Row, i: number) => ({
    id: String(i), sourceId: 'max', accountRef: '1111', amount: effectiveAmount(row), description: row.description,
    date: localDate(row.date, zone), processedDate: localDate(row.processedDate, zone), status: row.status, memo: '',
  }));
}

test('MAX כולל החזר של הלוואה ישנה פעם אחת בחיוב ובתחזית לצד קנייה רגילה', async () => {
  const cardTxns = await maxRows(loan, { ...loan, purchaseDate: due, planName: 'רגילה', comments: '', actualPaymentAmount: 50 });
  assert.equal(cardTxns.length, 2);
  const result = analyze({
    today, horizonDays: 30, recurring: [], bankTxns: [], cardTxns,
    accounts: [{ id: 'a', label: 'בנק', balance: 1000, balanceAt: null, alertBelow: 0, overdraftLimit: 0 }],
    cardSources: [{ id: 'max', label: 'MAX', fundingAccount: 'a', fundingOverrides: {}, billingDay: 10, chargeMatch: 'MAX' }],
  });
  assert.deepEqual(result.cardCharges.map(c => [c.date, c.txnCount, c.amount]), [[due, 2, -300.25]]);
  assert.equal(result.accounts[0]!.minBalance, 699.75);
});

test('MAX שומר אפס וזיכוי, ומפסיק על סכום חסר, תאריך חסר או תוכנית אחרת', async () => {
  const txns = await maxRows({ ...loan, actualPaymentAmount: 0, originalCurrency: 'USD' }, { ...loan, actualPaymentAmount: -25 });
  assert.deepEqual(txns.map(t => t.amount || 0).sort((a, b) => a - b), [0, 25]);
  for (const amount of [null, '', 'NaN']) await assert.rejects(maxRows({ ...loan, actualPaymentAmount: amount }), /INVALID_MAX_PAYMENT/);
  await assert.rejects(maxRows({ ...loan, paymentDate: undefined }), /INVALID_MAX_PAYMENT/);
  await assert.rejects(maxRows(loan, { ...loan, planName: 'לא מוכר' }), /Unknown transaction type .*planTypeId=999/);
});

test('כאל מדווחת על השלב וקוד רשת מוכר בלבד', async (t) => {
  applyLibraryPatches();
  const Cal = bankRequire('./lib/scrapers/visa-cal.js').default;
  const cal = new Cal({ startDate: new Date(), futureMonthsToScrape: 1 });
  cal.getCards = async () => [{ cardUniqueId: 'private-card' }];
  cal.getAuthorizationHeader = async () => 'private-token';
  let failAt = 0;
  let step = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (step++ < failAt) return Response.json({});
    const code = ['ENOTFOUND', 'ECONNRESET', 'private-code'][failAt];
    throw new TypeError('fetch failed', { cause: { errors: [{ code }], message: 'private-details' } });
  });
  for (const message of ['מסגרות (ENOTFOUND)', 'עסקאות ממתינות (ECONNRESET)', 'עסקאות לחיוב (fetch failed)']) {
    step = 0;
    await assert.rejects(cal.fetchData(), { message: 'CAL_FETCH ' + message });
    failAt++;
  }
});

test('תיקוני הספרייה: מוחלים פעם אחת, והקובץ נשאר תקין תחבירית', () => {
  const root = path.dirname(createRequire(import.meta.url).resolve('israeli-bank-scrapers/package.json'));
  const file = path.join(root, 'lib/scrapers/mizrahi.js');
  applyLibraryPatches();
  const again = applyLibraryPatches();
  assert.deepEqual(again, [], 'הרצה שנייה לא אמורה לשנות כלום');
  const src = fs.readFileSync(file, 'utf8');
  for (const id of ['mizrahi-postlogin', 'mizrahi-success', 'mizrahi-loggedout', 'mizrahi-logout', 'mizrahi-balanceinfo2', 'mizrahi-debug', 'mizrahi-pending-income', 'mizrahi-pending-debug', 'mizrahi-pending-amount']) assert.ok(src.includes(`cashwatch-patch:${id}`), id);
  assert.ok(src.includes('txn.date && Number.isFinite(txn.amount)'), 'מזרחי לא מחזיר שורת pending ריקה כתנועה');
  assert.ok(/cashwatch-patch(:mizrahi-balance)?/.test(src));
  assert.doesNotThrow(() => new vm.Script(src, { filename: 'mizrahi.js' }), 'הקובץ אחרי התיקון חייב להיות JS תקין');
  const nav = fs.readFileSync(path.join(root, 'lib/helpers/navigation.js'), 'utf8');
  assert.ok(nav.includes('cashwatch-patch:nav-redirect') && nav.includes('timeout = 90000'));
  assert.ok(src.includes('cashwatch-patch:mizrahi-postlogin') && src.includes('setTimeout(resolve, 90000)'), 'מזרחי ממתין עד 90 שניות למעבר איטי');
  assert.ok(src.includes('waitForUrl)(page, CHANGE_PASSWORD_URL).catch(() => new Promise(() => {}))'), 'מסלול החלפת סיסמה שאינו נדרש אינו מפיל כניסה רגילה');
  assert.doesNotThrow(() => new vm.Script(nav, { filename: 'navigation.js' }));
  // הקישור של "סיסמה שגויה" כבר לא גורם לעצירה מיידית
  assert.ok(!src.includes('waitUntilElementFound)(page, invalidPasswordSelector), (0, _navigation'));
});

/** מריצים את קטע ה-JS שמוזרק לספרייה על תשובת בנק מדומה */
async function runInfo(rows: Array<Record<string, unknown>>, fields: Record<string, unknown> = {}) {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...a: string[]) => (this: unknown, response: unknown) => Promise<Record<string, unknown>>;
  const fn = new AsyncFunction('response', `const o = { ${MIZRAHI_BALANCE_INFO_V2} }; return o.cashwatchBalanceInfo;`);
  return fn.call({ page: { evaluate: async () => '' } }, { body: { fields, table: { rows } } }) as Promise<{ auto?: { value: number; verified: boolean; order: string }; candidates: Array<{ from: string; value: number }> }>;
}
const row = (date: string, amount: number, balance: number) => ({ MC02PeulaTaaEZ: `${date}T00:00:00`, MC02SchumEZ: amount, MC02YitraEZ: balance });

test('יתרה רצה במזרחי: טבלה מהחדש לישן מאומתת חשבונית ומחזירה את היתרה של השורה הראשונה', async () => {
  const info = await runInfo([row('2026-11-02', -20, 113492.32), row('2026-11-01', -7, 113512.32), row('2026-10-16', 83314, 113519.32), row('2026-10-15', -100, 30205.32)]);
  assert.equal(info.auto?.verified, true);
  assert.equal(info.auto?.order, 'desc');
  assert.equal(info.auto?.value, 113492.32);
});

test('יתרה רצה במזרחי: טבלה מהישן לחדש מזוהה (הסדר מאומת, לא מנחשים לפי תאריכים)', async () => {
  const info = await runInfo([row('2026-10-15', -100, 30205.32), row('2026-10-16', 83314, 113519.32), row('2026-11-01', -7, 113512.32), row('2026-11-02', -20, 113492.32)]);
  assert.equal(info.auto?.order, 'asc');
  assert.equal(info.auto?.value, 113492.32);
});

test('יתרה רצה: אם החשבון לא מסתדר – לא קובעים אוטומטית (רק הצעה לבחירת המשתמש)', async () => {
  const info = await runInfo([row('2026-11-02', -20, 500), row('2026-11-01', -7, 9999), row('2026-10-16', 50, 123)]);
  assert.equal(info.auto, undefined);
  assert.ok(info.candidates.some((c) => c.from === 'row.MC02YitraEZ'), 'נשארת הצעה');
});

test('waitForRedirect: אם הדף מציג "סיסמה שגויה" – זורק CASHWATCH_BAD_CREDENTIALS; אחרת TIMEOUT רגיל', async () => {
  applyLibraryPatches();
  const root = path.dirname(createRequire(import.meta.url).resolve('israeli-bank-scrapers/package.json'));
  const nav = fs.readFileSync(path.join(root, 'lib/helpers/navigation.js'), 'utf8');
  assert.ok(nav.includes('cashwatch-patch:nav-badcreds'));
  assert.doesNotThrow(() => new vm.Script(nav, { filename: 'navigation.js' }));
  const { waitForRedirect } = createRequire(import.meta.url)(path.join(root, 'lib/helpers/navigation.js')) as { waitForRedirect: (p: unknown, t: number) => Promise<void> };
  // הספרייה ממשיכה לדגום את הכתובת גם אחרי ה-timeout עד שהדף נסגר – מדמים סגירה כדי שהתהליך יסתיים
  let closed = false;
  const page = (text: string) => ({ url: () => { if (closed) throw new Error('closed'); return 'https://x/login'; }, evaluate: async () => text });
  try {
    await assert.rejects(waitForRedirect(page('שם המשתמש או הסיסמה שגויים'), 1200), /CASHWATCH_BAD_CREDENTIALS/);
    await assert.rejects(waitForRedirect(page('ברוך הבא'), 1200), (e: Error) => /waiting for redirect/.test(e.message) && !/BAD_CREDENTIALS/.test(e.message));
  } finally { closed = true; }
});
