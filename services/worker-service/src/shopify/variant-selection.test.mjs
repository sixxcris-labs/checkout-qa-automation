import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildRadioVariantMatch,
  looksLikeGuideButton,
} from '../../dist/shopify/variant-selection.js';

test('flags Size Guide / Chart / Fit Guide / Measurements buttons', () => {
  for (const label of [
    'Size Guide',
    'size chart',
    'Size & Fit',
    'Size and Fit',
    'Fit Guide',
    'fit chart',
    'Measurements',
    'Sizing Chart',
    'Sizing guide',
    'View Size Guide ↗',
  ]) {
    assert.equal(looksLikeGuideButton(label), true, `expected guide button: "${label}"`);
  }
});

test('does NOT flag real variant labels', () => {
  for (const label of [
    'Small',
    'Medium',
    'Large',
    'X-Large',
    'XL',
    'Black',
    'White',
    'US 9',
    '32 / 30',
    '',
  ]) {
    assert.equal(looksLikeGuideButton(label), false, `should not flag: "${label}"`);
  }
});

test('buildRadioVariantMatch matches requested size by input value', () => {
  const match = buildRadioVariantMatch(
    [
      { index: 0, value: 'M 8 / W 9.5', label: 'M 8 / W 9.5' },
      { index: 1, value: 'M 9 / W 10.5', label: 'M 9 / W 10.5' },
    ],
    'M 9 / W 10.5',
  );

  assert.equal(match?.index, 1);
});

test('buildRadioVariantMatch matches requested size by label text', () => {
  const match = buildRadioVariantMatch(
    [
      { index: 0, value: 'sku-8', label: 'US 8' },
      { index: 1, value: 'sku-9', label: 'US 9' },
    ],
    '9',
  );

  assert.equal(match?.index, 1);
});

test('buildRadioVariantMatch picks the first available radio when no size is requested', () => {
  const match = buildRadioVariantMatch(
    [
      { index: 0, value: 'sku-8', label: 'US 8' },
      { index: 1, value: 'sku-9', label: 'US 9' },
    ],
    undefined,
  );

  assert.equal(match?.index, 0);
});
