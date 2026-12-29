import fs from 'node:fs';
import path from 'node:path';

/** מסתיר ערכי סודות ידועים. ערכים קצרים מ-5 תווים לא מוחלפים, כדי לא למחוק מספרים רגילים מהיומן */
export function redact(msg: string, secrets: Iterable<string>): string {
  let out = msg;
  const variants = new Set<string>();
  for (const s of secrets) if (s.length >= 5) {
    variants.add(s);
    const json = JSON.stringify(s);
    if (json.length > 2) variants.add(json.slice(1, -1));
    variants.add(encodeURIComponent(s));
  }
  for (const s of [...variants].sort((a, b) => b.length - a.length)) if (s) out = out.replaceAll(s, '•••');
  return out;
}

/** שגיאת ספק חיצוני עלולה לכלול גוף בקשה, כותרות או תשובת HTML עם פרטי כניסה. */
export function safeExternalError(raw: string, secrets: Iterable<string> = []): string {
  let first = String(raw).split(/\r?\n/, 1)[0] ?? '';
  // הספרייה עשויה לצרף נתוני request/response באותה שורה; משאירים רק תיאור כללי של הכשל.
  if (/\b(?:data|body|headers|extraHeaders|response body|result)\s*[:=]/i.test(first) || /MisparZihuy|Sisma|cardNumber|authorization/i.test(first)) {
    first = 'האתר החזיר שגיאה בתשובת ההתחברות (פרטי הבקשה הוסתרו)';
  }
  return redact(first, secrets).slice(0, 300);
}
/** כל המחרוזות בתוך אובייקט הסודות */
export function secretValues(o: unknown): string[] {
  return typeof o === 'string' ? [o] : o && typeof o === 'object' ? Object.values(o).flatMap(secretValues) : [];
}

/** לוג לקובץ (data/cashwatch.log) ולמסך. קובץ הלוג מקוצר כשהוא גדל, ומשמש לאבחון תקלות (אין בו סיסמאות). */
export function makeLogger(dataDir: string, secrets: () => unknown = () => null): (msg: string) => void {
  const file = path.join(dataDir, 'cashwatch.log');
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > 1_000_000) fs.writeFileSync(file, fs.readFileSync(file, 'utf8').slice(-300_000));
  } catch { /* לא קריטי */ }
  return (raw: string) => {
    let msg = raw;
    try { msg = redact(raw, secretValues(secrets())); } catch { /* הסודות לא נגישים, למשל מסד סגור */ }
    const line = `${new Date().toISOString()} ${msg}`;
    console.log(`${line.slice(11, 19)} ${msg}`);
    try { fs.appendFileSync(file, `${line}\n`); } catch { /* לא קריטי */ }
  };
}
