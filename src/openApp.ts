import { spawn } from 'node:child_process';
import path from 'node:path';
import { systemBrowsers } from './scrape/browsers.ts';

/**
 * פותח את הדשבורד בחלון "אפליקציה" נקי (בלי לשוניות וכתובת), עם פרופיל נפרד – כך זה מרגיש כמו תוכנה
 * ולא כמו אתר בדפדפן הרגיל. נשען על דפדפן מבוסס Chromium שכבר מותקן. אם אין – נפתח בדפדפן ברירת המחדל.
 */
export function openDashboardWindow(url: string, dataDir: string): void {
  try {
    const browser = systemBrowsers()[0];
    if (browser) {
      spawn(browser, [`--app=${url}`, `--user-data-dir=${path.join(dataDir, 'app-window')}`, '--window-size=1320,900', '--no-first-run', '--no-default-browser-check'], { stdio: 'ignore', detached: true }).unref();
      return;
    }
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { stdio: 'ignore', detached: true }).unref();
    else if (process.platform === 'darwin') spawn('open', [url], { stdio: 'ignore', detached: true }).unref();
  } catch { /* לא קריטי */ }
}
