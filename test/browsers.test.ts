import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { browsersForProfile, launchBrowser, parseRegisteredBrowsers } from '../src/scrape/browsers.ts';

test('רישום דפדפנים ב-Windows: מזהה Chromium בכל מיקום ומסנן Firefox ו-IE', () => {
  const out = [
    '    (Default)    REG_SZ    Brave',
    '    (Default)    REG_SZ    "D:\\My Apps\\Brave\\brave.exe"',
    '    (Default)    REG_SZ    C:\\Program Files\\Internet Explorer\\iexplore.exe',
    '    (Default)    REG_SZ    "C:\\Program Files\\Mozilla Firefox\\firefox.exe"',
    '    (ברירת מחדל)    REG_SZ    "C:\\Vivaldi\\vivaldi.exe" --flag',
  ].join('\r\n');
  assert.deepEqual(parseRegisteredBrowsers(out), ['D:\\My Apps\\Brave\\brave.exe', 'C:\\Vivaldi\\vivaldi.exe']);
});

test('פרופיל קיים נשאר בדפדפן שלו, ועובר רק כשהדפדפן הוסר', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-br-'));
  assert.deepEqual(browsersForProfile(dir, ['edge', 'brave']), ['edge', 'brave']);
  fs.writeFileSync(path.join(dir, 'Local State'), '{}');
  assert.deepEqual(browsersForProfile(dir, ['edge', 'brave']), ['edge']);
  fs.writeFileSync(path.join(dir, '.cashwatch-browser'), 'brave');
  assert.deepEqual(browsersForProfile(dir, ['edge', 'brave']), ['brave']);
  assert.deepEqual(browsersForProfile(dir, ['edge']), ['edge']);
});

test('נתיב דפדפן שגוי במשתנה סביבה מחזיר שגיאה ברורה', async () => {
  const prev = process.env.CHROMIUM_PATH;
  process.env.CHROMIUM_PATH = path.join(os.tmpdir(), 'no-such-browser.exe');
  try {
    await assert.rejects(launchBrowser(os.tmpdir(), {}), { type: 'BROWSER_NOT_FOUND' });
  } finally {
    if (prev === undefined) delete process.env.CHROMIUM_PATH; else process.env.CHROMIUM_PATH = prev;
  }
});
