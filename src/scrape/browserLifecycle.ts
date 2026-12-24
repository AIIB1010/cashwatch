import { spawnSync } from 'node:child_process';
import type { Browser } from 'puppeteer';

/** Close a Puppeteer browser and its private Chromium process tree before reusing the profile. */
export async function closeBrowser(browser: Browser): Promise<void> {
  const child = browser.process();
  try { await browser.close(); } catch { /* force-close below if needed */ }
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
    spawnSync(`${systemRoot}\\System32\\taskkill.exe`, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5_000, stdio: 'ignore' });
  } else {
    try { child.kill('SIGKILL'); } catch { /* the browser may have exited during cleanup */ }
  }
}
