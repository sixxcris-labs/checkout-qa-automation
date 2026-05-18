import type { Page } from 'playwright';
import type { CheckoutJobInput, JobEvent } from '@checkout-qa/shared';
import { makeEvent as ev } from '../automation/safe-action.js';
import type { JobProfiler } from '../automation/action-profiler.js';
import {
  trackedLocatorClick,
  type ClickMetricsRecorder,
} from '../analytics/click-metrics.js';

type EventSink = (event: JobEvent) => void;

/**
 * Per-field iframe candidates. Shopify Checkout Next renders each card field
 * inside its own iframe (`card-fields-number`, `card-fields-expiry`,
 * `card-fields-verification_value`, `card-fields-name`). The legacy checkout
 * and Stripe Elements use different names — try them all per field.
 */
const FIELD_FRAMES = {
  cardNumber: [
    'iframe[name^="card-fields-number"]',
    'iframe[id^="card-fields-number"]',
    'iframe[title="Field container for: Card number"]',
    'iframe[title*="Card number" i]',
    'iframe[name^="__privateStripeFrame"]',
  ],
  expiry: [
    'iframe[name^="card-fields-expiry"]',
    'iframe[id^="card-fields-expiry"]',
    'iframe[title="Field container for: Expiration date"]',
    'iframe[title*="Expiration" i]',
    'iframe[title*="Expiry" i]',
  ],
  cvv: [
    'iframe[name^="card-fields-verification_value"]',
    'iframe[id^="card-fields-verification_value"]',
    'iframe[title="Field container for: Security code"]',
    'iframe[title*="Security code" i]',
    'iframe[title*="CVC" i]',
    'iframe[title*="CVV" i]',
  ],
  name: [
    'iframe[name^="card-fields-name"]',
    'iframe[id^="card-fields-name"]',
    'iframe[title="Field container for: Name on card"]',
    'iframe[title*="Name on card" i]',
  ],
} as const;

const FIELD_SELECTORS = {
  cardNumber: [
    'input[autocomplete="cc-number"]',
    'input[name="number"]',
    'input[name*="number"]',
    'input[id*="number"]',
  ],
  name: [
    'input[autocomplete="cc-name"]',
    'input[name="name"]',
    'input[name*="name"]',
    'input[id*="name"]',
  ],
  expiry: [
    'input[autocomplete="cc-exp"]',
    'input[name="expiry"]',
    'input[name*="expiry"]',
    'input[name*="expiration"]',
    'input[id*="expiry"]',
    'input[id*="expiration"]',
  ],
  cvv: [
    'input[autocomplete="cc-csc"]',
    'input[name="verification_value"]',
    'input[name*="verification"]',
    'input[name*="cvv"]',
    'input[name*="cvc"]',
    'input[id*="verification"]',
    'input[id*="cvv"]',
    'input[id*="cvc"]',
  ],
} as const;

/**
 * Wait until at least one card-number iframe is attached AND its inner input is
 * present. Shopify Checkout Next loads payment iframes asynchronously after
 * the review page renders — without this wait, fillAny() probes too early and
 * every iframe candidate misses, producing the false "payment fields not
 * available" diagnosis.
 */
async function waitForPaymentIframeReady(
  page: Page,
  emit: EventSink,
  timeoutMs = 15_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (const frameSelector of FIELD_FRAMES.cardNumber) {
    const remaining = Math.max(500, deadline - Date.now());
    const frameAttached = await page
      .locator(frameSelector)
      .first()
      .waitFor({ state: 'attached', timeout: remaining })
      .then(() => true)
      .catch(() => false);
    if (!frameAttached) continue;

    const remaining2 = Math.max(500, deadline - Date.now());
    const inputReady = await page
      .frameLocator(frameSelector)
      .locator('input')
      .first()
      .waitFor({ state: 'attached', timeout: remaining2 })
      .then(() => true)
      .catch(() => false);
    if (inputReady) {
      emit(
        ev('payment.iframe.ready', 'Card-number iframe is ready for input.', 'info', {
          frame: frameSelector,
        }),
      );
      return true;
    }
  }
  emit(
    ev(
      'payment.iframe.not_ready',
      `No card-number iframe became ready within ${timeoutMs}ms.`,
      'warn',
    ),
  );
  return false;
}

async function fillAny(
  page: Page,
  selectors: readonly string[],
  frames: readonly string[],
  value: string,
  profiler?: JobProfiler,
  clickMetrics?: ClickMetricsRecorder,
): Promise<boolean> {
  // 1. Page-level (legacy checkout — inputs live directly on the page).
  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    if (await locator.isVisible().catch(() => false)) {
      await locator.fill(value).catch(() => undefined);
      if ((await locator.inputValue().catch(() => '')) !== '') return true;
    }
  }

  // 2. Per-field iframe scan (Checkout Next / Stripe).
  for (const frameSelector of frames) {
    const frameAttached = await page
      .locator(frameSelector)
      .first()
      .waitFor({ state: 'attached', timeout: 1_500 })
      .then(() => true)
      .catch(() => false);
    if (!frameAttached) continue;

    const frame = page.frameLocator(frameSelector);
    for (const selector of selectors) {
      const locator = frame.locator(selector).first();
      const attached = await locator
        .waitFor({ state: 'attached', timeout: 1_500 })
        .then(() => true)
        .catch(() => false);
      if (!attached) continue;
      profiler?.count('iframeInteractions');
      await locator.fill(value).catch(() => undefined);
      if ((await locator.inputValue().catch(() => '')) !== '') return true;
      // Some Shopify frames reject .fill — fall back to keyboard typing.
      await trackedLocatorClick(page, locator, {
        recorder: clickMetrics,
        purpose: 'payment_field_focus',
        selector,
        label: 'payment field',
        timeout: 1_000,
      }).catch(() => undefined);
      await page.keyboard.type(value, { delay: 20 }).catch(() => undefined);
      if ((await locator.inputValue().catch(() => '')) !== '') return true;
    }
  }
  return false;
}

export async function runPaymentSimulation(
  page: Page,
  input: Pick<CheckoutJobInput, 'paymentMode' | 'testPaymentProfile'>,
  emit: EventSink,
  checkpoint: (name: string) => Promise<void>,
  profiler?: JobProfiler,
  clickMetrics?: ClickMetricsRecorder,
): Promise<void> {
  if (input.paymentMode !== 'test_simulation') return;

  // This feature is for sandbox/test gateway QA only. Do not use with real card
  // data. The worker must not click final order submission automatically.
  emit(ev('payment.simulation.start', 'Starting sandbox/test payment simulation.'));
  const profile = input.testPaymentProfile;
  if (!profile || profile.testOnly !== true) {
    emit(ev('payment.simulation.guardrail_failed', 'Payment simulation profile failed test-only guardrail.', 'error'));
    emit(ev('payment.simulation.stopped_before_submit', 'Stopped before final payment submission.', 'warn'));
    return;
  }

  emit(ev('payment.simulation.profile_loaded', 'Loaded test-only payment simulation profile.'));
  const expMonth = profile.expMonth.padStart(2, '0').slice(-2);
  const expYear = profile.expYear.slice(-2);
  const expiry = `${expMonth}/${expYear}`;

  // Shopify Checkout Next loads payment iframes asynchronously. Block until
  // the card-number iframe is mounted + has an input — without this the first
  // fill races a not-yet-rendered frame and every field falsely fails.
  await waitForPaymentIframeReady(page, emit, 15_000);

  const cardOk = await fillAny(page, FIELD_SELECTORS.cardNumber, FIELD_FRAMES.cardNumber, profile.cardNumber, profiler, clickMetrics);
  if (cardOk) emit(ev('payment.field.card_number_filled', 'Filled test card number field.'));
  const nameOk = await fillAny(page, FIELD_SELECTORS.name, FIELD_FRAMES.name, profile.nameOnCard, profiler, clickMetrics);
  if (nameOk) emit(ev('payment.field.name_filled', 'Filled name on card field.'));
  const expiryOk = await fillAny(page, FIELD_SELECTORS.expiry, FIELD_FRAMES.expiry, expiry, profiler, clickMetrics);
  if (expiryOk) emit(ev('payment.field.expiry_filled', 'Filled payment expiry field.'));
  const cvvOk = await fillAny(page, FIELD_SELECTORS.cvv, FIELD_FRAMES.cvv, profile.cvv, profiler, clickMetrics);
  if (cvvOk) emit(ev('payment.field.cvv_filled', 'Filled payment CVV field.'));

  const filledCount = [cardOk, nameOk, expiryOk, cvvOk].filter(Boolean).length;
  if (filledCount === 0) {
    emit(ev('payment.simulation.unavailable', 'Payment fields were not available for test simulation.', 'warn'));
  } else if (filledCount < 4) {
    emit(
      ev('payment.simulation.partial', `Filled ${filledCount}/4 payment fields.`, 'warn', {
        cardOk,
        nameOk,
        expiryOk,
        cvvOk,
      }),
    );
  } else {
    emit(ev('payment.simulation.complete', 'Payment simulation fields filled where available.'));
  }
  await checkpoint('payment-simulation-filled');
}
