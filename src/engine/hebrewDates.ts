import type { ISODate, RecurringItem } from '../types.ts';
import { fmtDate, toUtc } from './dates.ts';

export const HEBREW_MONTHS = [
  { id: 'tishrei', he: 'תשרי', en: 'Tishri' },
  { id: 'heshvan', he: 'חשוון', en: 'Heshvan' },
  { id: 'kislev', he: 'כסלו', en: 'Kislev' },
  { id: 'tevet', he: 'טבת', en: 'Tevet' },
  { id: 'shevat', he: 'שבט', en: 'Shevat' },
  { id: 'adar1', he: 'אדר א׳', en: 'Adar I' },
  { id: 'adar', he: 'אדר / אדר ב׳', en: 'Adar' },
  { id: 'nisan', he: 'ניסן', en: 'Nisan' },
  { id: 'iyar', he: 'אייר', en: 'Iyar' },
  { id: 'sivan', he: 'סיוון', en: 'Sivan' },
  { id: 'tammuz', he: 'תמוז', en: 'Tamuz' },
  { id: 'av', he: 'אב', en: 'Av' },
  { id: 'elul', he: 'אלול', en: 'Elul' },
] as const;

export type HebrewMonth = typeof HEBREW_MONTHS[number]['id'];
export interface HebrewDate { year: number; month: HebrewMonth; day: number }

const formatter = new Intl.DateTimeFormat('en-u-ca-hebrew-nu-latn', {
  timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric',
});
const monthIds: Record<string, HebrewMonth> = {
  Tishri: 'tishrei', Heshvan: 'heshvan', Cheshvan: 'heshvan', Kislev: 'kislev', Tevet: 'tevet', Shevat: 'shevat',
  'Adar I': 'adar1', 'Adar II': 'adar', Adar: 'adar', Nisan: 'nisan', Iyar: 'iyar', Sivan: 'sivan', Tamuz: 'tammuz', Tammuz: 'tammuz', Av: 'av', Elul: 'elul',
};
const values = (date: Date): HebrewDate => {
  const p = Object.fromEntries(formatter.formatToParts(date).map((x) => [x.type, x.value]));
  const month = monthIds[p.month ?? ''];
  if (!month) throw new Error(`חודש עברי לא מזוהה: ${p.month}`);
  return { year: Number(p.year), month, day: Number(p.day) };
};

export function toHebrewDate(date: ISODate): HebrewDate { return values(toUtc(date)); }

const isLeap = (year: number): boolean => [0, 3, 6, 8, 11, 14, 17].includes(year % 19);
const monthsInYear = (year: number): HebrewMonth[] => {
  const out: HebrewMonth[] = ['tishrei', 'heshvan', 'kislev', 'tevet', 'shevat'];
  if (isLeap(year)) out.push('adar1', 'adar'); else out.push('adar');
  out.push('nisan', 'iyar', 'sivan', 'tammuz', 'av', 'elul');
  return out;
};
const monthsBeforeYear = (year: number): number => 12 * (year - 1) + Math.floor((7 * (year - 1) + 1) / 19);
const monthSerial = (year: number, month: HebrewMonth): number => {
  const pos = monthsInYear(year).indexOf(month);
  if (pos < 0) throw new Error(`${month} לא קיים בשנת ${year}`);
  return monthsBeforeYear(year) + pos;
};

/** ממיר תאריך עברי לתאריך לועזי. בחודש בן 29 יום אפשר לבקש להצמיד את יום 30 לסוף החודש. */
export function fromHebrewDate(h: HebrewDate, clamp = false): ISODate {
  if (!Number.isInteger(h.year) || h.year < 1 || !Number.isInteger(h.day) || h.day < 1 || h.day > 30 || !monthsInYear(h.year).includes(h.month)) {
    throw new Error('התאריך העברי אינו תקין');
  }
  const gregorianYear = h.year - 3761;
  const start = Date.UTC(gregorianYear, 0, 1, 12);
  const end = Date.UTC(gregorianYear + 2, 0, 1, 12);
  let last: ISODate | null = null;
  for (let ms = start; ms < end; ms += 86_400_000) {
    const d = new Date(ms);
    const got = values(d);
    if (got.year !== h.year || got.month !== h.month) continue;
    last = fmtDate(d);
    if (got.day === h.day) return last;
  }
  if (clamp && h.day === 30 && last) return last;
  throw new Error('התאריך העברי שבחרת אינו קיים בשנה הזו');
}

/** כל המועדים העבריים בטווח, מומרִים ללועזי לפני כניסה למנוע התחזית. */
export function hebrewOccurrences(item: RecurringItem, from: ISODate, to: ISODate): ISODate[] {
  const out: ISODate[] = [];
  if (item.startDate && item.startDate === item.endDate) return item.startDate >= from && item.startDate <= to ? [item.startDate] : [];
  const anchorDate = item.startDate ? toHebrewDate(item.startDate) : null;
  const anchorYear = item.hebrewYear ?? anchorDate?.year ?? toHebrewDate(from).year;
  const anchorMonth = (item.hebrewMonth as HebrewMonth | null) ?? anchorDate?.month ?? 'tishrei';
  const anchor = monthSerial(anchorYear, anchorMonth);
  const interval = Math.max(1, item.intervalMonths || 1);
  const firstYear = Math.max(1, toHebrewDate(from).year - 1);
  const lastYear = toHebrewDate(to).year + 1;
  for (let year = firstYear; year <= lastYear; year++) {
    for (const month of monthsInYear(year)) {
      // פעם בשנה = אותו חודש עברי בכל שנה; שנה עברית יכולה לכלול 12 או 13 חודשים.
      if (interval === 12 && month !== anchorMonth) continue;
      if (interval !== 12 && (((monthSerial(year, month) - anchor) % interval) + interval) % interval !== 0) continue;
      const date = fromHebrewDate({ year, month, day: item.dayOfMonth }, true);
      if (date < from || date > to || (item.startDate && date < item.startDate) || (item.endDate && date > item.endDate)) continue;
      out.push(date);
    }
  }
  return out;
}
