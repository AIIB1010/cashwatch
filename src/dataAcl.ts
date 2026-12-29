import { execFile } from 'node:child_process';
import path from 'node:path';

type Exec = (exe: string, args: string[]) => Promise<string>;
const run: Exec = (exe, args) => new Promise((resolve, reject) => {
  execFile(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', exe), args, { windowsHide: true, timeout: 60_000 }, (e, out) => (e ? reject(e) : resolve(String(out))));
});

/**
 * מגביל את תיקיית הנתונים למשתמש הנוכחי, ל-SYSTEM ולמנהלים. לפי SID, כי שמות הקבוצות מתורגמים בכל שפה של Windows.
 * מחזיר null בהצלחה, או הסבר אם נכשל (לא עוצר את התוכנה).
 */
export async function restrictDataDir(dir: string, exec: Exec = run): Promise<string | null> {
  try {
    const sid = /S-1-[\d-]+/.exec(await exec('whoami.exe', ['/user', '/fo', 'csv', '/nh']))?.[0];
    if (!sid) throw new Error('לא נמצא מזהה המשתמש');
    const grant = [sid, 'S-1-5-18', 'S-1-5-32-544'].map((s) => `*${s}:(OI)(CI)F`);
    // reset קודם: /grant:r מחליף רק את מי שברשימה, והרשאה שניתנה ישירות על התיקייה (למשל Everyone) הייתה נשארת
    await exec('icacls.exe', [dir, '/reset', '/q']);
    await exec('icacls.exe', [dir, '/inheritance:r', '/grant:r', ...grant, '/q']);
    return null;
  } catch (e) {
    return `לא הצלחתי להגביל את הרשאות תיקיית הנתונים. משתמשים אחרים במחשב עלולים לגשת לקבצים (${(e instanceof Error ? e.message : String(e)).split('\n')[0]!.slice(0, 120)}).`;
  }
}
