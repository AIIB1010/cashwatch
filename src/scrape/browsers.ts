import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser, LaunchOptions } from 'puppeteer';
import { clearProfileLocks, pruneProfileCaches } from './profile.ts';

/** דפדפנים מבוססי Chromium. Firefox לא כאן: תשובות רשת (HTTPResponse.text) שהספרייה צריכה לא נתמכות ב-WebDriver BiDi. */
const CHROMIUM_EXE = /[\\/](msedge|chrome|brave|vivaldi|opera|chromium)\.exe$/i;

/** שולף נתיבי דפדפנים נתמכים מפלט של reg query, כולל התקנות במיקום לא רגיל */
export function parseRegisteredBrowsers(regOutput: string): string[] {
  return regOutput.split(/\r?\n/)
    .map((line) => /REG_(?:EXPAND_)?SZ\s+"?([^"]+?\.exe)/i.exec(line)?.[1])
    .filter((p): p is string => !!p && CHROMIUM_EXE.test(p));
}

function knownPaths(): string[] {
  if (process.platform === 'win32') {
    const { ProgramFiles: pf, 'ProgramFiles(x86)': x86, LOCALAPPDATA: local } = process.env;
    // הסדר של Edge/Chrome נשמר מגרסאות קודמות, כדי שפרופילים קיימים יישארו באותו דפדפן
    const at = (root: string | undefined, rel: string) => (root ? [path.join(root, rel)] : []);
    const edge = 'Microsoft\\Edge\\Application\\msedge.exe', chrome = 'Google\\Chrome\\Application\\chrome.exe';
    const others = ['BraveSoftware\\Brave-Browser\\Application\\brave.exe', 'Vivaldi\\Application\\vivaldi.exe', 'Chromium\\Application\\chrome.exe'];
    return [
      ...at(x86, edge), ...at(pf, chrome), ...at(pf, edge), ...at(x86, chrome), ...at(local, chrome),
      ...others.flatMap((rel) => [pf, x86, local].flatMap((root) => at(root, rel))),
      ...at(local, 'Programs\\Opera\\opera.exe'),
    ];
  }
  if (process.platform === 'darwin') {
    return ['Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Vivaldi', 'Chromium', 'Opera'].map((n) => `/Applications/${n}.app/Contents/MacOS/${n}`);
  }
  const names = ['google-chrome', 'chromium', 'chromium-browser', 'google-chrome-stable', 'microsoft-edge', 'brave-browser', 'vivaldi', 'opera'];
  return [...names.map((n) => `/usr/bin/${n}`), '/snap/bin/chromium', '/snap/bin/brave'];
}

function registeredBrowsers(): string[] {
  if (process.platform !== 'win32') return [];
  const reg = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe');
  return ['HKCU', 'HKLM'].flatMap((hive) => {
    const r = spawnSync(reg, ['query', `${hive}\\SOFTWARE\\Clients\\StartMenuInternet`, '/s', '/ve'], { encoding: 'utf8', windowsHide: true, timeout: 5_000 });
    return parseRegisteredBrowsers(r.stdout ?? '');
  });
}

/** כל הדפדפנים הנתמכים שמותקנים במחשב, לפי סדר עדיפות קבוע */
export function systemBrowsers(): string[] {
  const seen = new Set<string>();
  return [...knownPaths(), ...registeredBrowsers()].filter((p) => {
    const key = process.platform === 'win32' ? p.toLowerCase() : p;
    if (seen.has(key) || !fs.existsSync(p)) return false;
    seen.add(key);
    return true;
  });
}

export class BrowserLaunchError extends Error {
  readonly type: 'BROWSER_NOT_FOUND' | 'BROWSER_LAUNCH';
  constructor(type: BrowserLaunchError['type'], message: string) { super(message); this.type = type; }
}

const MARKER = '.cashwatch-browser';

/**
 * אילו דפדפנים לנסות על הפרופיל. עוגיות מוצפנות לפי דפדפן, ולכן פרופיל קיים נשאר בדפדפן שלו
 * ("מכשיר מוכר" בבנק) ולא עובר לאחר בגלל כשל רגעי. רק אם הדפדפן הוסר עוברים לבא בתור.
 */
export function browsersForProfile(profileDir: string, installed: string[]): string[] {
  let marked = '';
  try { marked = fs.readFileSync(path.join(profileDir, MARKER), 'utf8').trim(); } catch { /* עוד לא נרשם */ }
  if (installed.includes(marked)) return [marked];
  return !marked && fs.existsSync(path.join(profileDir, 'Local State')) ? installed.slice(0, 1) : installed;
}

/** נקודת ההפעלה היחידה של דפדפן לבנקים: משתנה סביבה, אחר כך הדפדפן של puppeteer, ואז המותקנים במחשב */
export async function launchBrowser(profileDir: string, options: LaunchOptions): Promise<Browser> {
  const puppeteer = (await import('puppeteer')).default;
  const env = process.env.CHROMIUM_PATH || process.env.PUPPETEER_EXECUTABLE_PATH;
  if (env && !fs.existsSync(env)) throw new BrowserLaunchError('BROWSER_NOT_FOUND', `הדפדפן שהוגדר במשתנה הסביבה לא נמצא: ${env}`);
  let installed = env ? [env] : [];
  if (!env) {
    let bundled = '';
    try { bundled = await puppeteer.executablePath(); } catch { /* לא הורד */ }
    installed = [...(bundled && fs.existsSync(bundled) ? [bundled] : []), ...systemBrowsers()];
  }
  if (!installed.length) throw new BrowserLaunchError('BROWSER_NOT_FOUND', 'לא נמצא במחשב דפדפן נתמך');

  fs.mkdirSync(profileDir, { recursive: true });
  try { pruneProfileCaches(profileDir); } catch { /* שאריות מריצה שקרסה; לא קריטי */ }
  const errors: string[] = [];
  for (const executablePath of env ? installed : browsersForProfile(profileDir, installed)) {
    if (options.signal?.aborted) break;
    clearProfileLocks(profileDir);
    try {
      // pipe: בלי זה Chromium פותח פורט ניפוי מקומי, וכל תוכנה במחשב יכולה להתחבר דרכו לחשבון הבנק הפתוח
      const browser = await puppeteer.launch({ ...options, executablePath, userDataDir: profileDir, pipe: true });
      try { fs.writeFileSync(path.join(profileDir, MARKER), executablePath); } catch { /* לא קריטי */ }
      return browser;
    } catch (e) {
      errors.push(`${path.basename(executablePath)}: ${(e instanceof Error ? e.message : String(e)).split('\n')[0]!.slice(0, 160)}`);
    }
  }
  throw new BrowserLaunchError('BROWSER_LAUNCH', `הדפדפן לא נפתח (${errors.join('; ') || 'בוטל'})`);
}
