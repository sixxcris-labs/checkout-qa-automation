/**
 * Tests for the safe-action module's pure helpers. The verify()/safeClick()
 * paths need a real Playwright Page, so those belong in an E2E suite — see
 * docs/ARCHITECTURE.md "Testing strategy". These cover the bits that don't.
 *
 * Run after `npm run build`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { VerificationError, makeEvent } from '../dist/automation/safe-action.js';

test('VerificationError carries the failing gate', () => {
  const err = new VerificationError('covered', 'something is on top');
  assert.equal(err.gate, 'covered');
  assert.equal(err.name, 'VerificationError');
  assert.match(err.message, /on top/);
});

test('makeEvent produces a well-formed JobEvent', () => {
  const event = makeEvent('act.click', 'Clicking the thing');
  assert.equal(event.step, 'act.click');
  assert.equal(event.level, 'info');
  assert.equal(event.message, 'Clicking the thing');
  assert.ok(!Number.isNaN(Date.parse(event.ts)), 'ts should be a valid ISO timestamp');
});

test('makeEvent respects an explicit level', () => {
  const event = makeEvent('verify.exists', 'not found', 'error');
  assert.equal(event.level, 'error');
});
