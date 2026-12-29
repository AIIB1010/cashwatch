import fs from 'node:fs';
import path from 'node:path';

/** מסתיר ערכי סודות ידועים. ערכים קצרים מ-5 תווים לא מוחלפים, כדי לא למחוק מספרים רגילים מהיומן */
export function redact(msg: string, secrets: Iterable<string>): string {
  let out = msg;
  for (const s of [...new Set(secrets)].filter((x) => x.length >= 5).sort((a, b) => b.length - a.length)) out = out.replaceAll(s, '•••');
  return out;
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
