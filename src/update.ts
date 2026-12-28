import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Store } from './db.ts';

/**
 * עדכון מגרסאות ב-GitHub (Releases). הנתונים (תיקיית data) לא נוגעים בעדכון: המתקין מחליף רק את קבצי התוכנה.
 * בדיקה: פעם ביום מול api.github.com (אפשר לכבות). התקנה אוטומטית: רק בהתקנה מקובץ ההתקנה (יש runtime\node.exe), ב-Windows.
 * אימות: חובה קובץ checksum (SHA-256) מצורף לאותו Release. הערה: זה מגן מפני הורדה פגומה, לא מפני חשבון GitHub שנפרץ
 * (בשביל זה צריך חתימה דיגיטלית על הקובץ).
 */
export interface UpdateInfo {
  current: string;
  latest: string | null;
  available: boolean;
  releaseUrl?: string;
  notes?: string;
  /** גרסת ספריית הגירוד שנכללה בבניית ה-Release (לצורך בדיקת תאימות). */
  scraperBundledVersion?: string;
  /** השוואת גרסת הספרייה המותקנת מול תג latest ב-npm. */
  scraper?: { current: string; latest: string | null; available: boolean; checkedAt: string; error?: string };
  assetUrl?: string;
  sha256Url?: string;
  checkedAt: string;
  error?: string;
}

export const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const UPDATE_CACHE_KEY = 'update_cache';

const parse = (v: string): number[] =>
  v.replace(/^v/, '').split('-')[0]!.split('.').map((x) => Number.parseInt(x, 10) || 0);

/** חיובי אם a חדשה מ-b */
export function compareVersions(a: string, b: string): number {
  const x = parse(a), y = parse(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** מטמון בדיקה עשוי להישאר אחרי שהמתקין החליף גרסה; תמיד מחשבים זמינות מחדש מול הגרסה שרצה עכשיו. */
export function updateForVersion(info: UpdateInfo | null, current: string, currentScraper?: string): UpdateInfo | null {
  if (!info) return null;
  const scraper = info.scraper && currentScraper
    ? { ...info.scraper, current: currentScraper, available: !!info.scraper.latest && compareVersions(info.scraper.latest, currentScraper) > 0 }
    : info.scraper;
  return { ...info, current, available: !!info.latest && compareVersions(info.latest, current) > 0, scraper };
}

/** גרסת ספריית הגירוד מתוך חבילת התוכנה המותקנת. */
export function installedScraperVersion(root = projectRootDir()): string | null {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(root, 'node_modules', 'israeli-bank-scrapers', 'package.json'), 'utf8')) as { version?: unknown };
    return typeof p.version === 'string' && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(p.version) ? p.version : null;
  } catch { return null; }
}

/** שומר את תוצאת בדיקת העדכון במסד הנתונים. */
export function cacheUpdate(store: Store, info: UpdateInfo): void {
  store.setKv(UPDATE_CACHE_KEY, JSON.stringify(info));
}

/** קורא את תוצאת בדיקת העדכון השמורה במסד הנתונים. */
export function readCachedUpdate(store: Store): UpdateInfo | null {
  try {
    const raw = store.getKv(UPDATE_CACHE_KEY);
    if (!raw) return null;

    const info = JSON.parse(raw) as UpdateInfo;

    if (
      typeof info !== 'object' ||
      info === null ||
      typeof info.current !== 'string' ||
      typeof info.available !== 'boolean' ||
      typeof info.checkedAt !== 'string'
    ) {
      return null;
    }

    return info;
  } catch {
    return null;
  }
}

type FetchFn = (url: string, init?: {
  signal?: AbortSignal;
  headers?: Record<string, string>;
}) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
  headers?: Headers;
  body?: ReadableStream<Uint8Array> | null;
}>;

const ALLOWED_HOSTS = /^https:\/\/(github\.com|objects\.githubusercontent\.com|release-assets\.githubusercontent\.com)\//;

export async function checkForUpdate(
  repo: string,
  current: string,
  fetchFn: FetchFn = fetch as unknown as FetchFn,
  now = new Date(),
): Promise<UpdateInfo> {
  const base: UpdateInfo = {
    current,
    latest: null,
    available: false,
    checkedAt: now.toISOString(),
  };

  if (!REPO_RE.test(repo)) {
    return { ...base, error: 'שם פרויקט לא תקין' };
  }

  try {
    const res = await fetchFn(
      `https://api.github.com/repos/${repo}/releases/latest`,
      {
        signal: AbortSignal.timeout(15_000),
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `CashWatch/${current}`,
        },
      },
    );

    if (res.status === 404) {
      return {
        ...base,
        error: 'לא נמצא Release ציבורי (הפרויקט פרטי, או שעוד לא פורסמה גרסה)',
      };
    }

    if (!res.ok) {
      return { ...base, error: `GitHub החזיר ${res.status}` };
    }

    const j = (await res.json()) as {
      tag_name?: string;
      html_url?: string;
      body?: string;
      draft?: boolean;
      prerelease?: boolean;
      assets?: Array<{ name: string; browser_download_url: string }>;
    };

    if (!j.tag_name || j.draft || j.prerelease) {
      return base;
    }

    const latest = j.tag_name.replace(/^v/, '');
    const exe = j.assets?.find((a) => /^CashWatch-Setup-[\d.]+\.exe$/.test(a.name));
    const sha = exe
      ? j.assets?.find((a) => a.name === `${exe.name}.sha256`)
      : undefined;

    return {
      ...base,
      latest,
      available: compareVersions(latest, current) > 0,
      releaseUrl: j.html_url?.startsWith(`https://github.com/`) ? j.html_url : undefined,
      notes: (j.body ?? '').replace(/CashWatch-Scraper-Version:\s*\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/i, '').trim().slice(0, 2000) || undefined,
      scraperBundledVersion: (j.body ?? '').match(/CashWatch-Scraper-Version:\s*(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/i)?.[1],
      assetUrl: exe && ALLOWED_HOSTS.test(exe.browser_download_url)
        ? exe.browser_download_url
        : undefined,
      sha256Url: sha && ALLOWED_HOSTS.test(sha.browser_download_url)
        ? sha.browser_download_url
        : undefined,
    };
  } catch (e) {
    return {
      ...base,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

/** בודק את תג latest הציבורי של ספריית הגירוד. עדכון יותקן רק דרך Release מלא של CashWatch שעבר CI. */
export async function checkScraperVersion(
  current: string,
  fetchFn: FetchFn = fetch as unknown as FetchFn,
  now = new Date(),
): Promise<NonNullable<UpdateInfo['scraper']>> {
  const base = { current, latest: null, available: false, checkedAt: now.toISOString() } as const;
  try {
    const res = await fetchFn('https://registry.npmjs.org/israeli-bank-scrapers/latest', { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return { ...base, error: `npm החזיר ${res.status}` };
    const body = await res.json() as { version?: unknown };
    const latest = typeof body.version === 'string' ? body.version : '';
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(latest)) return { ...base, error: 'npm החזיר מספר גרסה לא תקין' };
    return { ...base, latest, available: compareVersions(latest, current) > 0 };
  } catch (e) {
    return { ...base, error: e instanceof Error ? e.message : String(e) };
  }
}

/** מוריד את המתקין, מאמת SHA-256 מול הקובץ שבאותו Release, ומחזיר נתיב. זורק שגיאה אם האימות נכשל. */
export async function downloadInstaller(
  info: UpdateInfo,
  dir: string,
  fetchFn: FetchFn = fetch as unknown as FetchFn,
  onProgress?: (receivedBytes: number, totalBytes?: number) => void,
): Promise<string> {
  if (!info.assetUrl || !info.sha256Url) {
    throw new Error('ל-Release אין קובץ התקנה עם checksum – אי אפשר לעדכן אוטומטית. הורד ידנית מדף ה-Release.');
  }

  const want = (
    (await (await fetchFn(info.sha256Url, {
      signal: AbortSignal.timeout(30_000),
    })).text()).trim().split(/\s+/)[0] ?? ''
  ).toLowerCase();

  if (!/^[0-9a-f]{64}$/.test(want)) {
    throw new Error('קובץ ה-checksum לא תקין');
  }

  const res = await fetchFn(info.assetUrl, {
    signal: AbortSignal.timeout(30 * 60_000),
  });

  if (!res.ok) {
    throw new Error(`הורדת המתקין נכשלה (${res.status})`);
  }

  const parsedLength = Number(res.headers?.get('content-length'));
  const totalBytes = Number.isFinite(parsedLength) && parsedLength > 0 ? parsedLength : undefined;
  let buf: Buffer;
  if (res.body) {
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let receivedBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      receivedBytes += chunk.length;
      if (receivedBytes > 400_000_000) {
        await reader.cancel();
        throw new Error('גודל המתקין חריג');
      }
      chunks.push(chunk);
      onProgress?.(receivedBytes, totalBytes);
    }
    buf = Buffer.concat(chunks, receivedBytes);
  } else {
    buf = Buffer.from(await res.arrayBuffer());
    onProgress?.(buf.length, totalBytes);
  }

  if (buf.length < 1_000_000 || buf.length > 400_000_000) {
    throw new Error('גודל המתקין חריג');
  }

  const got = createHash('sha256').update(buf).digest('hex');

  if (got !== want) {
    throw new Error('אימות ה-checksum נכשל – הקובץ שהורד לא תואם. העדכון בוטל.');
  }

  fs.mkdirSync(dir, { recursive: true });

  const file = path.join(dir, `CashWatch-Setup-${info.latest}.exe`);
  fs.writeFileSync(file, buf);

  return file;
}

export function projectRootDir(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));

  for (let i = 0; i < 5; i++) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    dir = path.dirname(dir);
  }

  return process.cwd();
}

/** התקנה מקובץ ההתקנה (עם Node מובנה): רק שם אפשר להחליף קבצים בבטחה אוטומטית */
export function canAutoInstall(
  root = projectRootDir(),
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === 'win32'
    && fs.existsSync(path.join(root, 'runtime', 'node.exe'))
    && fs.existsSync(path.join(root, 'windows', 'update.ps1'));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** מפעיל את סקריפט העדכון, מתעד את הפעלתו ומחכה לאישור מ-PowerShell. */
export async function launchUpdater(
  installer: string,
  root = projectRootDir(),
): Promise<void> {
  const script = path.join(root, 'windows', 'update.ps1');
  const dataDir = path.join(root, 'data');
  const psStatus = path.join(dataDir, 'update-ps-status.json');
  const nodeLog = path.join(dataDir, 'update-node.log');
  const updaterLog = path.join(dataDir, 'update.log');

  if (!fs.existsSync(script)) {
    throw new Error(`סקריפט העדכון חסר: ${script}`);
  }

  if (!fs.existsSync(installer)) {
    throw new Error(`קובץ המתקין שהורד לא נמצא: ${installer}`);
  }

  fs.mkdirSync(dataDir, { recursive: true });

  const log = (message: string) => {
    try {
      fs.appendFileSync(
        nodeLog,
        `${new Date().toISOString()} ${message}\r\n`,
        'utf8',
      );
    } catch {
      // The diagnostic log must not stop the update.
    }
  };

  try {
    fs.rmSync(psStatus, { force: true });
  } catch (e) {
    throw new Error(
      `לא ניתן לנקות את קובץ מצב העדכון: ${e instanceof Error ? e.message : String(e)}`,
    );
  }

  const powerShell = process.env.SystemRoot
    ? path.join(
        process.env.SystemRoot,
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      )
    : 'powershell.exe';

  const updaterArgs = [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-WindowStyle',
    'Hidden',
    '-File',
    script,
    '-Installer',
    installer,
    '-Root',
    root,
    '-StatusFile',
    psStatus,
  ];

  log(`Preparing updater. PowerShell=${powerShell}`);
  log(`Script=${script}`);
  log(`Installer=${installer}`);
  log(`Root=${root}`);
  log(`PS status=${psStatus}`);
  log(`Updater log=${updaterLog}`);

  // Do not use Node's detached spawn on Windows here. On the affected setup,
  // PowerShell processes created that way receive a spawn event but never run
  // their script. Start a short-lived PowerShell launcher synchronously instead;
  // it creates the real updater with Start-Process, which survives this process.
  const payload = Buffer.from(
    JSON.stringify({ executable: powerShell, args: updaterArgs }),
    'utf8',
  ).toString('base64');

  const launcher = [
    `$ErrorActionPreference = 'Stop'`,
    `$payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}')) | ConvertFrom-Json`,
    `$quotedArgs = @($payload.args | ForEach-Object { '"' + ([string]$_).Replace('"', '\\"') + '"' })`,
    `$child = Start-Process -FilePath $payload.executable -ArgumentList ($quotedArgs -join ' ') -WindowStyle Hidden -PassThru`,
    `Write-Output $child.Id`,
  ].join('; ');

  const encodedLauncher = Buffer.from(launcher, 'utf16le').toString('base64');
  log('Starting detached updater through PowerShell Start-Process.');

  const launch = spawnSync(
    powerShell,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      encodedLauncher,
    ],
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
    },
  );

  if (launch.error) {
    log(`PowerShell launcher error: ${launch.error.message}`);
    throw new Error(
      `לא ניתן להפעיל את מפעיל העדכון: ${launch.error.message}. פרטים: ${updaterLog}`,
    );
  }

  if (launch.status !== 0) {
    const detail = (launch.stderr || launch.stdout || `ExitCode=${launch.status}`).trim();
    log(`PowerShell launcher failed. ExitCode=${launch.status}; ${detail}`);
    throw new Error(`הפעלת תהליך העדכון נכשלה: ${detail}. פרטים: ${updaterLog}`);
  }

  const childPid = (launch.stdout ?? '').trim();
  log(`Updater process created. PID=${childPid || 'not reported'}`);
  if (launch.stderr?.trim()) {
    log(`PowerShell launcher stderr: ${launch.stderr.trim()}`);
  }

  // Wait for the real updater script to confirm that it has started.
  for (let i = 0; i < 150; i++) {
    try {
      const raw = fs.readFileSync(psStatus, 'utf8').replace(/^\uFEFF/, '');
      const state = JSON.parse(raw) as {
        state?: string;
        message?: string;
      };

      if (state.state === 'started') {
        log('Updater script confirmed: started');
        return;
      }

      if (state.state === 'failed') {
        const message = state.message || 'PowerShell דיווח על כישלון ללא פירוט';
        log(`Updater script reported failure: ${message}`);
        throw new Error(`${message}. פרטים: ${updaterLog}`);
      }

      if (state.state === 'installed') {
        log('Updater script reported installed');
        return;
      }
    } catch (e) {
      if (e instanceof SyntaxError) {
        // The status file may be in the middle of being written; retry.
      } else if (e instanceof Error && !/ENOENT/.test(e.message)) {
        throw e;
      }
    }

    await sleep(100);
  }

  log('Timeout: updater script did not write a started status within 15 seconds.');
  throw new Error(
    `תהליך העדכון נוצר (PID=${childPid || 'לא ידוע'}), אך הסקריפט לא אישר התחלה בתוך 15 שניות. בדוק את ${updaterLog} ואת ${nodeLog}`,
  );
}
