import fs from 'node:fs';
import path from 'node:path';

export interface FailureSnapshotStatus {
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
}

/** Returns a screenshot only when it belongs to the latest failed attempt. */
export function currentFailureScreenshot(dataDir: string, sourceId: string, status?: FailureSnapshotStatus): string | null {
  const failedAt = status?.lastAttemptAt ? Date.parse(status.lastAttemptAt) : NaN;
  if (!status?.lastError || !Number.isFinite(failedAt) || (status.lastSuccessAt && status.lastSuccessAt >= status.lastAttemptAt!)) return null;
  const dir = path.resolve(dataDir, 'failures');
  let newest: { file: string; at: number } | null = null;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(`${sourceId}-`) || !name.endsWith('.png')) continue;
      const file = path.join(dir, name);
      const stat = fs.statSync(file);
      if (stat.size <= 5_000) continue; // דף ריק אינו צילום כישלון שימושי
      const at = stat.mtimeMs;
      if (!newest || at > newest.at) newest = { file, at };
    }
  } catch { /* directory may not exist */ }
  return newest && newest.at >= failedAt - 2000 ? newest.file : null;
}
