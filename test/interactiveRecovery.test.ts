import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsInteractiveRecovery } from '../src/scrape/interactiveRecovery.ts';

test('reopens the persistent bank profile for recognized verification and Mizrahi session failures only', () => {
  assert.equal(needsInteractiveRecovery({ sourceId: 'mizrahi-1', ok: false, attempts: 1, durationMs: 1, needsUserVerification: true }, 'mizrahi'), true);
  assert.equal(needsInteractiveRecovery({ sourceId: 'mizrahi-1', ok: false, attempts: 1, durationMs: 1, error: 'GENERAL_ERROR: Login failed with UNKNOWN_ERROR error' }, 'mizrahi'), true);
  assert.equal(needsInteractiveRecovery({ sourceId: 'max-1', ok: false, attempts: 1, durationMs: 1, error: 'GENERAL_ERROR: Login failed with UNKNOWN_ERROR error' }, 'max'), false);
  assert.equal(needsInteractiveRecovery({ sourceId: 'mizrahi-1', ok: false, attempts: 1, durationMs: 1, error: 'INVALID_PASSWORD: rejected' }, 'mizrahi'), false);
  assert.equal(needsInteractiveRecovery({ sourceId: 'mizrahi-1', ok: true, attempts: 1, durationMs: 1 }, 'mizrahi'), false);
});
