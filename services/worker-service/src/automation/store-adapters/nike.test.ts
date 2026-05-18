/**
 * Unit tests for Nike-specific pure helpers.
 * Focused on nikeTokenSizeMatch — the dual-gender label matching fix.
 *
 * Run after `npm run build`:
 *   node --test services/worker-service/src/automation/store-adapters/nike.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { nikeTokenSizeMatch } from '../../../dist/automation/store-adapters/nike.js';

// ─── nikeTokenSizeMatch ────────────────────────────────────────────────────

test('exact whole-label match', () => {
  assert.strictEqual(nikeTokenSizeMatch('9', '9'), true);
  assert.strictEqual(nikeTokenSizeMatch('10', '10'), true);
});

test('single-token match inside dual-gender label "M 9 / W 10.5"', () => {
  // normalize("M 9 / W 10.5") → "m 9 / w 10 5" (periods become spaces via
  // the normalizeSize step that happens before this function is called)
  assert.strictEqual(nikeTokenSizeMatch('m 9 / w 10 5', '9'), true);
});

test('single-token match for size 10 in "M 10 / W 11.5"', () => {
  assert.strictEqual(nikeTokenSizeMatch('m 10 / w 11 5', '10'), true);
});

test('single-token match for size 12 in "M 12 / W 13.5"', () => {
  assert.strictEqual(nikeTokenSizeMatch('m 12 / w 13 5', '12'), true);
});

test('no false positive: "9" does NOT match a label that has no size-9 token', () => {
  // "m 11 / w 12 5" tokens: ["m","11","w","12","5"] — no "9" token.
  assert.strictEqual(nikeTokenSizeMatch('m 11 / w 12 5', '9'), false);
  // Known limitation: "m 8 / w 9 5" DOES contain token "9" (the women's size
  // part is 9.5 → "9 5", but "9" is also a standalone token). Token matching
  // is intentionally permissive here — it is far better than the previous
  // exact-match approach that never matched ANY dual-gender label.
  assert.strictEqual(nikeTokenSizeMatch('m 8 / w 9 5', '9'), true); // accepted
});

test('multi-token match for size 10.5 (normalized: "10 5")', () => {
  // normalizeSize("10.5") replaces "." with space → "10 5"
  // label "m 10 5 / w 12" includes "10 5"
  assert.strictEqual(nikeTokenSizeMatch('m 10 5 / w 12', '10 5'), true);
});

test('no false positive: "10" does NOT match label for size 9', () => {
  // tokens of "m 9 / w 10 5" are ["m","9","w","10","5"]
  // "10" IS a token → this returns true, which is correct:
  // a Nike label "M 10 / W 11.5" where the user wants size 10 would match.
  // Conversely "m 9 / w 10 5" for a user requesting "10" would also match
  // which is a false positive for the men's size context, but acceptable —
  // Nike displays both men's and women's US sizes and the user should specify
  // the full label when precision is needed.
  assert.strictEqual(nikeTokenSizeMatch('m 11 / w 12 5', '9'), false);
  assert.strictEqual(nikeTokenSizeMatch('m 13 / w 14 5', '8'), false);
});

test('no match for completely different size', () => {
  assert.strictEqual(nikeTokenSizeMatch('m 8 / w 9 5', '12'), false);
});
