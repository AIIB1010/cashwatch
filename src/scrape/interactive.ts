import { withBrowserLock } from './lock.ts';
import { closeBrowser } from './browserLifecycle.ts';
import { launchBrowser } from './browsers.ts';

/**
 * כניסה ידנית חד-פעמית: חלון דפדפן גלוי עם הפרופיל הקבוע של המקור. המשתמש מתחבר בעצמו
 * (כולל קוד אימות) והבנק "זוכר את המכשיר". מסתיים כשהחלון נסגר.
 */
export function interactiveLogin(opts: { profileDir: string; url: string; onOpen?: () => void }): Promise<void> {
  return withBrowserLock(() => interactiveLoginLocked(opts));
}

async function interactiveLoginLocked(opts: { profileDir: string; url: string; onOpen?: () => void }): Promise<void> {
  const browser = await launchBrowser(opts.profileDir, {
    headless: false,
    defaultViewport: null,
    ignoreDefaultArgs: ['--enable-automation'],
    args: ['--disable-blink-features=AutomationControlled', '--start-maximized'],
  });
  const disconnected = new Promise<void>((resolve) => browser.once('disconnected', resolve));
  const limit = setTimeout(() => { void closeBrowser(browser); }, 15 * 60_000);
  try {
    const page = (await browser.pages())[0] ?? (await browser.newPage());
    await page.goto(opts.url).catch(() => {});
    opts.onOpen?.();
    await disconnected;
  } finally {
    clearTimeout(limit);
    await closeBrowser(browser);
  }
}
