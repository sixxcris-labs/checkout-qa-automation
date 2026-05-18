import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';

import {
  buildCheckoutRunMetrics,
  writeCheckoutRunMetrics,
} from '../../dist/analytics/run-metrics.js';

const events = [
  { ts: '2026-05-15T06:00:00.000Z', step: 'product.nav.ok', level: 'info', message: 'Product/store page loaded.', data: { url: 'https://store.example' } },
  { ts: '2026-05-15T06:00:01.000Z', step: 'queue_or_throttle.detected', level: 'warn', message: 'Queue/throttle/waiting room detected.', data: { url: 'https://store.example/throttle' } },
  { ts: '2026-05-15T06:00:02.000Z', step: 'checkout.loading_shell_detected', level: 'warn', message: 'Checkout loading shell still visible.', data: { url: 'https://store.example/throttle' } },
  { ts: '2026-05-15T06:00:03.000Z', step: 'checkout.hydration_wait.timeout', level: 'warn', message: 'Checkout did not hydrate before timeout.', data: { url: 'https://store.example/throttle' } },
  { ts: '2026-05-15T06:00:04.000Z', step: 'variant.select.complete', level: 'info', message: 'Variant selection complete.' },
  { ts: '2026-05-15T06:00:05.000Z', step: 'add_to_cart.click', level: 'info', message: 'Add-to-cart click completed.' },
  { ts: '2026-05-15T06:00:06.000Z', step: 'checkout.entered', level: 'info', message: 'Checkout page reached.', data: { url: 'https://store.example/checkout' } },
  { ts: '2026-05-15T06:00:07.000Z', step: 'checkout.hydration_wait.success', level: 'info', message: 'Checkout hydrated and fields are available.' },
  { ts: '2026-05-15T06:00:08.000Z', step: 'checkout.fields_ready', level: 'info', message: 'Checkout contact/shipping fields filled.', data: { filledCount: 7, attemptedCount: 8 } },
  // This stale state.detected event reproduces the bug: the classifier fires
  // before payment-frame detection and sees an empty DOM snapshot.
  { ts: '2026-05-15T06:00:08.500Z', step: 'state.detected', level: 'info', message: 'Detected state: checkout_empty_or_blocked', data: { state: 'checkout_empty_or_blocked', where: 'before-review-detect' } },
  { ts: '2026-05-15T06:00:09.000Z', step: 'payment.frame_detected', level: 'info', message: 'Payment iframe detected.' },
  { ts: '2026-05-15T06:00:10.000Z', step: 'payment.test_fill.complete', level: 'info', message: 'Test payment fields filled.' },
  { ts: '2026-05-15T06:00:11.000Z', step: 'payment.submit_button_visible', level: 'info', message: 'Submit payment button is visible.' },
  { ts: '2026-05-15T06:00:12.000Z', step: 'checkout.final_payment_ready', level: 'info', message: 'Test payment details filled and submit payment button is visible. Stopped before payment submission.', data: { url: 'https://store.example/checkouts/123' } },
];

const profileSummary = {
  totalDurationMs: 26659,
  perStep: [
    { step: 'product.nav', startedAt: 1, finishedAt: 736, durationMs: 735, ok: true },
    { step: 'checkout.hydration', startedAt: 736, finishedAt: 6805, durationMs: 6069, ok: true },
    { step: 'job.total', startedAt: 0, finishedAt: 25297, durationMs: 25297, ok: true },
  ],
  counters: {
    fastActions: 0,
    adaptiveRetries: 1,
    failedSelectors: 0,
    iframeInteractions: 4,
    pressSequentialFallbacks: 0,
    domFallbacks: 0,
  },
  finalStopReason:
    'Test payment details filled and submit payment button is visible. Stopped before payment submission.',
};

const clicks = {
  summary: {
    totalClicks: 2,
    successfulClicks: 1,
    failedClicks: 0,
    blockedClicks: 1,
    skippedClicks: 0,
    averageMsBetweenClicks: 500,
    minMsBetweenClicks: 500,
    maxMsBetweenClicks: 500,
    clicksByPurpose: { variant_select: 1, add_to_cart: 1 },
    failuresByPurpose: { add_to_cart: 1 },
    firstClickAt: '2026-05-15T06:00:04.000Z',
    lastClickAt: '2026-05-15T06:00:04.500Z',
  },
  timeline: [
    {
      index: 1,
      at: '2026-05-15T06:00:04.000Z',
      elapsedSinceRunStartMs: 4000,
      msSincePreviousClick: null,
      purpose: 'variant_select',
      label: 'US 9',
      url: 'https://store.example',
      result: 'success',
    },
    {
      index: 2,
      at: '2026-05-15T06:00:04.500Z',
      elapsedSinceRunStartMs: 4500,
      msSincePreviousClick: 500,
      purpose: 'add_to_cart',
      label: 'Add to Cart',
      url: 'https://store.example',
      result: 'blocked',
      blocker: { tagName: 'DIV', className: 'modal-backdrop' },
    },
  ],
};

test('buildCheckoutRunMetrics preserves detailed telemetry and terminal fields', () => {
  const metrics = buildCheckoutRunMetrics({
    jobId: 'job-123',
    target: 'await_approval',
    startedAt: '2026-05-15T06:00:00.000Z',
    finishedAt: '2026-05-15T06:00:12.000Z',
    storeUrl: 'https://store.example',
    productUrl: 'https://store.example/products/shirt',
    status: 'successful',
    failureReason: null,
    events,
    profileSummary,
    clicks,
  });

  assert.equal(metrics.status, 'successful');
  assert.equal(metrics.durationMs, 12000);
  assert.equal(metrics.failureReason, null);
  assert.equal(metrics.target, 'await_approval');
  assert.equal(metrics.readinessScore, 100);
  assert.equal(metrics.readinessLevel, 'complete');
  assert.equal(metrics.finalStopReason, profileSummary.finalStopReason);
  assert.equal(metrics.queueOrThrottleDetected, true);
  assert.equal(metrics.throttleUrlDetected, true);
  assert.equal(metrics.queueMetrics.queueHitCount, 1);
  assert.equal(metrics.queueMetrics.throttleUrlHitCount >= 1, true);
  assert.equal(metrics.productLoaded, true);
  assert.equal(metrics.variantSelected, true);
  assert.equal(metrics.addToCartConfirmed, true);
  assert.equal(metrics.checkoutEntered, true);
  assert.equal(metrics.checkoutHydrationSuccess, true);
  assert.equal(metrics.checkoutFieldsReady, true);
  assert.equal(metrics.paymentFrameDetected, true);
  assert.equal(metrics.testPaymentFilled, true);
  assert.equal(metrics.submitPaymentButtonVisible, true);
  assert.equal(metrics.finalPaymentReady, true);
  // The raw state.detected event says checkout_empty_or_blocked, but reconciliation
  // must upgrade it to checkout_review_or_payment_ready since finalPaymentReady=true.
  assert.equal(metrics.lastDetectedState, 'checkout_review_or_payment_ready');
  assert.equal(metrics.durationsMs.checkoutHydration, 6069);
  assert.equal(metrics.durationsMs.total, 25297);
  assert.equal(metrics.counters.adaptiveRetries, 1);
  assert.equal(metrics.events.total, events.length);
  assert.equal(metrics.events.warn, 3);
  assert.equal(metrics.finalUrl, 'https://store.example/checkouts/123');
  assert.equal(metrics.storeUrl, 'https://store.example');
  assert.equal(metrics.productUrl, 'https://store.example/products/shirt');
  assert.equal(metrics.clicks.summary.totalClicks, 2);
  assert.equal(metrics.clicks.summary.blockedClicks, 1);
  assert.equal(metrics.clicks.timeline[1].msSincePreviousClick, 500);
});

test('writeCheckoutRunMetrics writes detailed json and summarized csv in centralized folder', async () => {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'checkout-run-metrics-'));
  try {
    const metrics = buildCheckoutRunMetrics({
      jobId: 'job-123',
      target: 'await_approval',
      startedAt: '2026-05-15T06:00:00.000Z',
      finishedAt: '2026-05-15T06:00:12.000Z',
      storeUrl: 'https://store.example',
      productUrl: 'https://store.example/products/shirt',
      status: 'successful',
      failureReason: null,
      events,
      profileSummary,
      clicks,
    });

    const first = await writeCheckoutRunMetrics({
      artifactRoot: rootDir,
      metrics,
    });

    assert.equal(first.metricsJson, 'run-metrics/job-123.metrics.json');
    assert.equal(first.metricsCsv, 'run-metrics/runs.csv');
    await stat(path.join(rootDir, 'run-metrics', 'job-123.metrics.json'));
    await stat(path.join(rootDir, 'run-metrics', 'runs.csv'));
    await assert.rejects(stat(path.join(rootDir, 'job-123', 'metrics.json')));

    const second = await writeCheckoutRunMetrics({
      artifactRoot: rootDir,
      metrics: {
        ...metrics,
        status: 'failed',
        failureReason: 'Checkout timed out.',
        readinessScore: 40,
        readinessLevel: 'weak',
      },
    });

    assert.equal(second.metricsJson, 'run-metrics/job-123.metrics.json');
    const json = JSON.parse(
      await readFile(path.join(rootDir, 'run-metrics', 'job-123.metrics.json'), 'utf8'),
    );
    assert.equal(json.status, 'failed');
    assert.equal(json.failureReason, 'Checkout timed out.');
    assert.equal(json.readinessScore, 40);
    assert.equal(json.queueMetrics.queueHitCount, 1);
    assert.equal(json.durationsMs.checkoutHydration, 6069);
    assert.equal(json.clicks.summary.totalClicks, 2);
    assert.equal(json.clicks.timeline.length, 2);

    const csv = await readFile(path.join(rootDir, 'run-metrics', 'runs.csv'), 'utf8');
    const rows = csv.trim().split(/\r?\n/);
    assert.equal(rows.length, 2);
    assert.match(rows[1], /job-123/);
    assert.match(rows[1], /failed/);
    assert.match(rows[0], /clickCount/);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('reconciliation: stale checkout_empty_or_blocked is upgraded when paymentFrameDetected', () => {
  const staleEvents = [
    { ts: '2026-05-15T06:00:00.000Z', step: 'product.nav.ok', level: 'info', message: 'OK', data: { url: 'https://store.example' } },
    { ts: '2026-05-15T06:00:01.000Z', step: 'add_to_cart.click', level: 'info', message: 'ATC' },
    { ts: '2026-05-15T06:00:02.000Z', step: 'checkout.entered', level: 'info', message: 'Entered', data: { url: 'https://store.example/checkout' } },
    { ts: '2026-05-15T06:00:03.000Z', step: 'checkout.fields_ready', level: 'info', message: 'Fields ready', data: { filledCount: 5 } },
    { ts: '2026-05-15T06:00:04.000Z', step: 'state.detected', level: 'info', message: 'Detected state: checkout_empty_or_blocked', data: { state: 'checkout_empty_or_blocked', where: 'before-review-detect' } },
    { ts: '2026-05-15T06:00:05.000Z', step: 'payment.frame_detected', level: 'info', message: 'Payment iframe detected.' },
  ];
  const m = buildCheckoutRunMetrics({
    jobId: 'reconcile-1',
    target: 'await_approval',
    startedAt: '2026-05-15T06:00:00.000Z',
    finishedAt: '2026-05-15T06:00:05.000Z',
    status: 'successful',
    failureReason: null,
    events: staleEvents,
    clicks: { summary: { totalClicks: 0, successfulClicks: 0, failedClicks: 0, blockedClicks: 0, skippedClicks: 0, averageMsBetweenClicks: 0, minMsBetweenClicks: 0, maxMsBetweenClicks: 0, clicksByPurpose: {}, failuresByPurpose: {} }, timeline: [] },
  });
  assert.equal(m.lastDetectedState, 'checkout_payment');
  assert.equal(m.paymentFrameDetected, true);
  assert.equal(m.checkoutFieldsReady, true);
});

test('reconciliation: checkout_empty_or_blocked preserved when no readiness signals', () => {
  const emptyEvents = [
    { ts: '2026-05-15T06:00:00.000Z', step: 'product.nav.ok', level: 'info', message: 'OK', data: { url: 'https://store.example' } },
    { ts: '2026-05-15T06:00:01.000Z', step: 'add_to_cart.click', level: 'info', message: 'ATC' },
    { ts: '2026-05-15T06:00:02.000Z', step: 'checkout.entered', level: 'info', message: 'Entered', data: { url: 'https://store.example/checkout' } },
    { ts: '2026-05-15T06:00:03.000Z', step: 'state.detected', level: 'info', message: 'Detected state: checkout_empty_or_blocked', data: { state: 'checkout_empty_or_blocked', where: 'after-checkout-entry' } },
  ];
  const m = buildCheckoutRunMetrics({
    jobId: 'reconcile-2',
    target: 'await_approval',
    startedAt: '2026-05-15T06:00:00.000Z',
    finishedAt: '2026-05-15T06:00:03.000Z',
    status: 'failed',
    failureReason: 'Checkout empty',
    events: emptyEvents,
    clicks: { summary: { totalClicks: 0, successfulClicks: 0, failedClicks: 0, blockedClicks: 0, skippedClicks: 0, averageMsBetweenClicks: 0, minMsBetweenClicks: 0, maxMsBetweenClicks: 0, clicksByPurpose: {}, failuresByPurpose: {} }, timeline: [] },
  });
  assert.equal(m.lastDetectedState, 'checkout_empty_or_blocked');
  assert.equal(m.checkoutFieldsReady, false);
  assert.equal(m.paymentFrameDetected, false);
  assert.equal(m.finalPaymentReady, false);
});

test('reconciliation: already-terminal state is not changed', () => {
  const terminalEvents = [
    { ts: '2026-05-15T06:00:00.000Z', step: 'product.nav.ok', level: 'info', message: 'OK', data: { url: 'https://store.example' } },
    { ts: '2026-05-15T06:00:01.000Z', step: 'add_to_cart.click', level: 'info', message: 'ATC' },
    { ts: '2026-05-15T06:00:02.000Z', step: 'checkout.entered', level: 'info', message: 'Entered', data: { url: 'https://store.example/checkout' } },
    { ts: '2026-05-15T06:00:03.000Z', step: 'checkout.fields_ready', level: 'info', message: 'Fields ready', data: { filledCount: 5 } },
    { ts: '2026-05-15T06:00:04.000Z', step: 'state.detected', level: 'info', message: 'Detected state: checkout_review_or_payment_ready', data: { state: 'checkout_review_or_payment_ready', where: 'final-detect' } },
    { ts: '2026-05-15T06:00:05.000Z', step: 'payment.frame_detected', level: 'info', message: 'Payment iframe detected.' },
    { ts: '2026-05-15T06:00:06.000Z', step: 'checkout.final_payment_ready', level: 'info', message: 'Ready', data: { url: 'https://store.example/checkouts/123' } },
  ];
  const m = buildCheckoutRunMetrics({
    jobId: 'reconcile-3',
    target: 'await_approval',
    startedAt: '2026-05-15T06:00:00.000Z',
    finishedAt: '2026-05-15T06:00:06.000Z',
    status: 'successful',
    failureReason: null,
    events: terminalEvents,
    clicks: { summary: { totalClicks: 0, successfulClicks: 0, failedClicks: 0, blockedClicks: 0, skippedClicks: 0, averageMsBetweenClicks: 0, minMsBetweenClicks: 0, maxMsBetweenClicks: 0, clicksByPurpose: {}, failuresByPurpose: {} }, timeline: [] },
  });
  assert.equal(m.lastDetectedState, 'checkout_review_or_payment_ready');
});
