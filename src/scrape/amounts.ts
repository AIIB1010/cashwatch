/**
 * הסכום שנחשב לחיוב בפועל בשורת כרטיס אשראי.
 * בישראכרט/אמקס שורה כמו "דמי כרטיס" עם "פטור" מגיעה עם סכום עסקה (dealSum) אבל סכום חיוב 0 (paymentSum=0).
 * אם נשתמש אז בסכום העסקה – נחשב חיוב שלא קיים. לכן: חיוב 0 בשקלים = 0.
 * חיוב 0 במטבע זר = סכום ההמרה עוד לא ידוע, ואז משתמשים בסכום המקורי כהערכה.
 */
export function effectiveAmount(t: { chargedAmount?: number; originalAmount?: number; originalCurrency?: string; chargedCurrency?: string; cashwatchMultiLoan?: boolean }): number {
  const charged = Number(t.chargedAmount);
  // סכום העסקה המקורי עלול להיות הקרן כולה. גם בחיוב אפס משתמשים רק בסכום ההחזר.
  if (t.cashwatchMultiLoan) return charged;
  const original = Number(t.originalAmount);
  if (Number.isFinite(charged) && charged !== 0) return charged;
  if (Number.isFinite(charged) && (t.originalCurrency ?? 'ILS') === 'ILS') return 0; // פטור/חיוב אפס בשקלים
  return Number.isFinite(original) ? original : 0;
}

function finiteAmount(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim()) {
    const amount = Number(value.replaceAll(',', '').trim());
    return Number.isFinite(amount) ? amount : undefined;
  }
  return undefined;
}

/** סכום בנק: מעדיפים chargedAmount לא אפס, אחריו originalAmount, ואפס מפורש נשאר אפס. */
export function effectiveBankAmount(t: { chargedAmount?: number | string; originalAmount?: number | string; incomeAmountStr?: string }): number | undefined {
  const charged = finiteAmount(t.chargedAmount);
  const original = finiteAmount(t.originalAmount);
  const income = finiteAmount(t.incomeAmountStr);
  if (charged !== undefined && charged !== 0) return charged;
  if (original !== undefined) return original;
  if (income !== undefined) return income;
  if (charged === 0) return 0;
  return undefined;
}
