import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fromHebrewDate, hebrewOccurrences, toHebrewDate } from '../src/engine/hebrewDates.ts';

test('המרת תאריך עברי ללועזי ובחזרה, כולל אדר א׳ בשנה מעוברת', () => {
  assert.equal(fromHebrewDate({ year: 5786, month: 'adar', day: 14 }), '2026-03-03');
  assert.deepEqual(toHebrewDate('2026-03-03'), { year: 5786, month: 'adar', day: 14 });
  assert.equal(fromHebrewDate({ year: 5787, month: 'adar1', day: 13 }), '2027-02-20');
  assert.throws(() => fromHebrewDate({ year: 5786, month: 'adar1', day: 13 }), /אינו תקין|לא קיים/);
});

test('יום 30 בחודש עברי קצר מוצמד לסוף החודש, ומחזור שנתי נשאר באותו חודש עברי', () => {
  const item = { id: 1, name: 'בדיקה', kind: 'expense' as const, accountId: 'a', amount: 10, dayOfMonth: 30,
    calendar: 'hebrew' as const, hebrewMonth: 'kislev', hebrewYear: 5786, intervalMonths: 12,
    anchorMonth: null, match: null, tolerancePct: 0, graceDays: 0, active: true, startDate: null, endDate: null, note: '' };
  const dates = hebrewOccurrences(item, '2025-10-01', '2028-12-31');
  assert.equal(dates.length, 4);
  assert.deepEqual(dates.map((d) => toHebrewDate(d)), [5786, 5787, 5788, 5789].map((year) => ({ year, month: 'kislev', day: 30 })));
});
