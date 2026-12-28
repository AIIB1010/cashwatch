import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Finding } from '../src/types.ts';
import { emailCandidatesForDay, includesEmailReminder } from '../src/notify/alertPolicy.ts';
import { Store } from '../src/db.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const finding: Finding = { key: 'low:poalim', kind: 'low-balance', severity: 'critical', title: 'יתרה נמוכה', body: 'בדיקה', fingerprint: 'state-1' };

test('email reminders are once per local day, while new and changed alerts still pass', () => {
  const items = [{ f: finding, tag: 'תזכורת' }, { f: { ...finding, key: 'new' } }, { f: { ...finding, key: 'changed' }, tag: 'עודכן' }];
  assert.deepEqual(emailCandidatesForDay(items, '2026-12-25', '2026-12-25').map((x) => x.f.key), ['new', 'changed']);
  assert.equal(includesEmailReminder(emailCandidatesForDay(items, '2026-12-25', '2026-12-25')), false);
  assert.deepEqual(emailCandidatesForDay(items, '2026-12-25', '2026-12-26').map((x) => x.f.key), ['low:poalim', 'new', 'changed']);
});

test('ignored alert stays hidden for the same state, but returns when changed or resolved and reappears', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-alert-'));
  const store = new Store(path.join(dir, 't.db'), Buffer.alloc(32, 1));
  const now = new Date().toISOString();
  store.upsertAlert(finding, now, true);
  assert.equal(store.ignoreAlert(finding.key), true);
  assert.equal(store.getAlertState(finding.key)?.dismissedFingerprint, finding.fingerprint);

  store.upsertAlert({ ...finding, fingerprint: 'state-2' }, now, false);
  assert.equal(store.getAlertState(finding.key)?.dismissedFingerprint, null);
  assert.equal(store.ignoreAlert(finding.key), true);
  store.resolveMissing([], now);
  store.upsertAlert(finding, now, false);
  assert.equal(store.getAlertState(finding.key)?.dismissedFingerprint, null);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
