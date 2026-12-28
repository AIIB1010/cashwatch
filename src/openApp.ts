import { spawn } from 'node:child_process';
import path from 'node:path';
import { systemBrowsers } from './scrape/browsers.ts';

/**
 * פותח את הדשבורד בחלון "אפליקציה" נקי (בלי לשוניות וכתובת), עם פרופיל נפרד – כך זה מרגיש כמו תוכנה
 * ולא כמו אתר בדפדפן הרגיל. נשען על דפדפן מבוסס Chromium שכבר מותקן. אם אין – נפתח בדפדפן ברירת המחדל.
 */
export function openDashboardWindow(url: string, dataDir: string, browsers = systemBrowsers()): void {
  const run = (cmd: string, args: string[], onError: () => void) => {
    try { spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', onError).unref(); } catch { onError(); }
  };
  const [browser, ...rest] = browsers;
  // דפדפן שלא נפתח (הוסר, חסום) לא מפיל את השרת: עוברים לבא בתור
  if (browser) run(browser, [`--app=${url}`, `--user-data-dir=${path.join(dataDir, 'app-window')}`, '--window-size=1320,900', '--no-first-run', '--no-default-browser-check'], () => openDashboardWindow(url, dataDir, rest));
  else if (process.platform === 'win32') run('cmd', ['/c', 'start', '', url], () => { /* לא קריטי */ });
  else if (process.platform === 'darwin') run('open', [url], () => { /* לא קריטי */ });
}
