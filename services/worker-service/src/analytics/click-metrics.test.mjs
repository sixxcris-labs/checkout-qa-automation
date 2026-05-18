import test from 'node:test';
import assert from 'node:assert/strict';

import { ClickMetricsRecorder } from '../../dist/analytics/click-metrics.js';

test('ClickMetricsRecorder records first click with null delta', () => {
  const recorder = new ClickMetricsRecorder(Date.now() - 100);

  const click = recorder.recordClick({
    purpose: 'variant_select',
    label: 'US 9',
    url: 'https://store.example/products/shoe',
    result: 'success',
  });

  assert.equal(click.index, 1);
  assert.equal(click.msSincePreviousClick, null);
  assert.equal(recorder.getSummary().totalClicks, 1);
});

test('ClickMetricsRecorder records positive delta and purpose counts', async () => {
  const recorder = new ClickMetricsRecorder();
  recorder.recordClick({
    purpose: 'variant_select',
    url: 'https://store.example/products/shoe',
    result: 'success',
  });

  await new Promise((resolve) => setTimeout(resolve, 5));

  const second = recorder.recordClick({
    purpose: 'add_to_cart',
    url: 'https://store.example/products/shoe',
    result: 'success',
  });
  const summary = recorder.getSummary();

  assert.equal(summary.totalClicks, 2);
  assert.equal(summary.clicksByPurpose.variant_select, 1);
  assert.equal(summary.clicksByPurpose.add_to_cart, 1);
  assert.equal(typeof second.msSincePreviousClick, 'number');
  assert.equal(second.msSincePreviousClick > 0, true);
  assert.equal(summary.minMsBetweenClicks, second.msSincePreviousClick);
  assert.equal(summary.maxMsBetweenClicks, second.msSincePreviousClick);
});

test('ClickMetricsRecorder summarizes blocked and failed clicks', () => {
  const recorder = new ClickMetricsRecorder();
  recorder.recordClick({
    purpose: 'overlay_dismiss',
    url: 'https://store.example',
    result: 'blocked',
    blocker: {
      tagName: 'DIV',
      className: 'modal-backdrop',
      text: 'Sign up',
    },
  });
  recorder.recordClick({
    purpose: 'checkout_entry',
    url: 'https://store.example/cart',
    result: 'failed',
    error: 'Timeout',
  });

  const summary = recorder.getSummary();

  assert.equal(summary.totalClicks, 2);
  assert.equal(summary.blockedClicks, 1);
  assert.equal(summary.failedClicks, 1);
  assert.equal(summary.successfulClicks, 0);
  assert.equal(summary.failuresByPurpose.overlay_dismiss, 1);
  assert.equal(summary.failuresByPurpose.checkout_entry, 1);
});
