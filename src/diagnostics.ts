import fs from 'node:fs';
import path from 'node:path';
import type { Store } from './db.ts';

/**
 * קובצי אבחון (צילום כשל, מועמדי יתרה, סכומים לא תקינים). מכילים פרטי חשבון, ולכן נשמרים מוצפנים.
 * קובץ קבוע לכל מקור וסוג: כל כשל דורס את הקודם, כך שהם לא נערמים ואין צורך במחיקה אוטומטית.
 */
export type DiagnosticKind = 'screenshot' | 'balance' | 'invalid-amount';
const KINDS: DiagnosticKind[] = ['screenshot', 'balance', 'invalid-amount'];
const MAX_BYTES = 5_000_000;

const fileOf = (dataDir: string, id: string, kind: DiagnosticKind) => {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('מזהה לא תקין');
  return path.join(dataDir, 'diagnostics', `${id}.${kind}.enc`);
};

export function saveDiagnostic(store: Store, dataDir: string, id: string, kind: DiagnosticKind, data: Uint8Array): boolean {
  if (data.length > MAX_BYTES) return false;
  const file = fileOf(dataDir, id, kind);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  store.sealFile(file, data);
  return true;
}

export function readDiagnostic(store: Store, dataDir: string, id: string, kind: DiagnosticKind): Buffer | null {
  try { return store.openFile(fileOf(dataDir, id, kind)); } catch { return null; }
}

export function deleteDiagnostics(dataDir: string, id: string): void {
  for (const k of KINDS) fs.rmSync(fileOf(dataDir, id, k), { force: true });
}

/** "מועמדים" ליתרה שנשמרו באיסוף האחרון (אם הבנק לא החזיר יתרה) */
export function balanceHints(store: Store, dataDir: string, id: string): Array<{ from: string; value: number }> {
  try {
    const info = JSON.parse(readDiagnostic(store, dataDir, id, 'balance')!.toString('utf8')) as { candidates?: Array<{ from: string; value: number }> };
    return (info.candidates ?? []).filter((c) => typeof c.value === 'number').slice(0, 8);
  } catch { return []; }
}

export interface FailureSnapshotStatus { lastAttemptAt: string | null; lastSuccessAt: string | null; lastError: string | null }

/** האם יש צילום ששייך לניסיון הכושל האחרון (ולא לניסיון ישן) */
export function hasFailureScreenshot(dataDir: string, id: string, status?: FailureSnapshotStatus): boolean {
  const failedAt = status?.lastAttemptAt ? Date.parse(status.lastAttemptAt) : NaN;
  if (!status?.lastError || !Number.isFinite(failedAt) || (status.lastSuccessAt && status.lastSuccessAt >= status.lastAttemptAt!)) return false;
  try { return fs.statSync(fileOf(dataDir, id, 'screenshot')).mtimeMs >= failedAt - 2000; } catch { return false; }
}

/** קבצים גלויים מגרסאות קודמות. רשימה סגורה של שמות, ונמחקים רק בלחיצת המשתמש */
export function legacyDiagnosticFiles(dataDir: string): string[] {
  const list = (dir: string, re: RegExp) => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && re.test(e.name)).map((e) => path.join(dir, e.name)); } catch { return []; } };
  return [...list(path.join(dataDir, 'failures'), /^[a-zA-Z0-9_-]+-\d+\.png$/), ...list(dataDir, /^debug-[a-zA-Z0-9_-]+\.json$/)];
}
