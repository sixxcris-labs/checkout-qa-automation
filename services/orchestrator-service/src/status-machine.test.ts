/**
 * Tests for the job status machine transition rules. Pure logic — no DB needed.
 * Run after `npm run build`.
 *
 * These mirror ALLOWED_TRANSITIONS in lib/job-service.ts. If you change the
 * machine, change both.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { JOB_STATUSES, TERMINAL_STATUSES, isTerminal } from '@checkout-qa/shared';

test('all terminal statuses are recognised by isTerminal', () => {
  for (const status of TERMINAL_STATUSES) {
    assert.equal(isTerminal(status), true, `${status} should be terminal`);
  }
});

test('non-terminal statuses are not flagged terminal', () => {
  const nonTerminal = JOB_STATUSES.filter((s) => !TERMINAL_STATUSES.includes(s));
  for (const status of nonTerminal) {
    assert.equal(isTerminal(status), false, `${status} should not be terminal`);
  }
});

test('expected status set is exactly the documented seven', () => {
  assert.deepEqual(
    [...JOB_STATUSES].sort(),
    [
      'awaiting_approval',
      'cancelled',
      'failed',
      'pending',
      'queued',
      'running',
      'success',
    ],
  );
});
