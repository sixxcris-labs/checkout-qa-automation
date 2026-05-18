/**
 * Unit tests for variant-selection pure helpers.
 * No Playwright required — these test the stateless matching/filtering logic.
 *
 * Run after `npm run build`:
 *   node --test services/worker-service/src/shopify/variant-selection.test.ts
 * (The test runner in package.json does `node --test` which discovers all
 *  *.test.ts / *.test.mjs / *.test.js files.)
 */
import test from 'node:test';
import assert from 'node:assert/strict';

// Import from the compiled dist so this works with `node --test` (no tsx).
import {
  buildRadioVariantMatch,
  looksLikeGuideButton,
  type RadioVariantCandidate,
} from '../../dist/shopify/variant-selection.js';

// ─── buildRadioVariantMatch ────────────────────────────────────────────────

test('buildRadioVariantMatch — returns null for empty candidates list', () => {
  assert.strictEqual(buildRadioVariantMatch([], '9'), null);
});

test('buildRadioVariantMatch — returns first candidate when no size requested', () => {
  const candidates: RadioVariantCandidate[] = [
    { index: 0, value: '8', label: 'Size 8' },
    { index: 1, value: '9', label: 'Size 9' },
  ];
  const result = buildRadioVariantMatch(candidates, undefined);
  assert.deepStrictEqual(result, candidates[0]);
});

test('buildRadioVariantMatch — returns null when list is empty and no size given', () => {
  assert.strictEqual(buildRadioVariantMatch([], undefined), null);
});

test('buildRadioVariantMatch — exact label match', () => {
  const candidates: RadioVariantCandidate[] = [
    { index: 0, value: '8', label: 'size 8' },
    { index: 1, value: '9', label: 'size 9' },
  ];
  const result = buildRadioVariantMatch(candidates, '9');
  assert.deepStrictEqual(result, candidates[1]);
});

test('buildRadioVariantMatch — exact value match', () => {
  const candidates: RadioVariantCandidate[] = [
    { index: 0, value: 'm', label: 'Medium' },
    { index: 1, value: 'l', label: 'Large' },
  ];
  // Normalize("l") === normalize("l") via value comparison
  const result = buildRadioVariantMatch(candidates, 'l');
  assert.deepStrictEqual(result, candidates[1]);
});

test('buildRadioVariantMatch — alias match: "small" resolves to "s" label', () => {
  const candidates: RadioVariantCandidate[] = [
    { index: 0, value: 's', label: 'S' },
    { index: 1, value: 'm', label: 'M' },
  ];
  const result = buildRadioVariantMatch(candidates, 'small');
  assert.deepStrictEqual(result, candidates[0]);
});

test('buildRadioVariantMatch — alias match: "medium" resolves to "m"', () => {
  const candidates: RadioVariantCandidate[] = [
    { index: 0, value: 's', label: 'S' },
    { index: 1, value: 'm', label: 'M' },
  ];
  const result = buildRadioVariantMatch(candidates, 'medium');
  assert.deepStrictEqual(result, candidates[1]);
});

test('buildRadioVariantMatch — partial include match for label', () => {
  const candidates: RadioVariantCandidate[] = [
    { index: 0, value: '8', label: 'US 8' },
    { index: 1, value: '9', label: 'US 9' },
  ];
  // normalize("US 9") = "us 9" which includes normalize("9") = "9"
  const result = buildRadioVariantMatch(candidates, '9');
  assert.deepStrictEqual(result, candidates[1]);
});

test('buildRadioVariantMatch — returns null when no candidate matches', () => {
  const candidates: RadioVariantCandidate[] = [
    { index: 0, value: '8', label: 'Size 8' },
    { index: 1, value: '9', label: 'Size 9' },
  ];
  const result = buildRadioVariantMatch(candidates, '12');
  assert.strictEqual(result, null);
});

// ─── looksLikeGuideButton ─────────────────────────────────────────────────

test('looksLikeGuideButton — detects "Size Guide"', () => {
  assert.strictEqual(looksLikeGuideButton('Size Guide'), true);
});

test('looksLikeGuideButton — detects "Size Chart"', () => {
  assert.strictEqual(looksLikeGuideButton('Size Chart'), true);
});

test('looksLikeGuideButton — detects "Size & Fit" (ampersand normalises to space)', () => {
  // "Size & Fit" normalises to "size fit" which matches "size fit" pattern
  assert.strictEqual(looksLikeGuideButton('Size & Fit'), true);
});

test('looksLikeGuideButton — detects "Fit Guide"', () => {
  assert.strictEqual(looksLikeGuideButton('Fit Guide'), true);
});

test('looksLikeGuideButton — does not flag a numeric size', () => {
  assert.strictEqual(looksLikeGuideButton('10'), false);
});

test('looksLikeGuideButton — does not flag a letter size', () => {
  assert.strictEqual(looksLikeGuideButton('M'), false);
  assert.strictEqual(looksLikeGuideButton('XL'), false);
});

test('looksLikeGuideButton — does not flag an empty string', () => {
  assert.strictEqual(looksLikeGuideButton(''), false);
});
