/**
 * payment-iframe.ts — handling Shopify / Stripe cross-origin payment iframes.
 *
 * KEY POINT: Shopify's card fields (and Stripe's, and most PSPs') live inside
 * cross-origin iframes. You CANNOT reach into them with `contentFrame()` and
 * walk the DOM — the browser's same-origin policy blocks that, and Playwright
 * surfaces it as the frame being unavailable.
 *
 * The correct tool is `page.frameLocator()`. A FrameLocator pierces the iframe
 * boundary and lets you locate elements *inside* the frame, lazily, the same way
 * page.locator() works for the main document.
 *
 *   // WRONG — will not work for cross-origin payment frames:
 *   const frame = await page.$('iframe#card').then(h => h.contentFrame());
 *
 *   // RIGHT:
 *   const cardNumber = page
 *     .frameLocator('iframe[name^="card-fields-number"]')
 *     .locator('input[name="number"]');
 *
 * --------------------------------------------------------------------------
 * THIS QA TOOL DOES NOT FILL REAL PAYMENT DETAILS.
 *
 * The default flow stops at the final review page, BEFORE payment is required,
 * and never enters card data. This module exists so the worker can:
 *   - detect that a payment iframe is present (a checkout-flow checkpoint), and
 *   - optionally drive PSP-provided TEST card numbers in a sandbox/test-mode
 *     store, if and only if the operator has explicitly enabled that.
 *
 * It must never be pointed at a live store with a real card. See
 * docs/GUARDRAILS.md.
 * --------------------------------------------------------------------------
 */
import type { FrameLocator, Page } from 'playwright';
import type { JobEvent } from '@checkout-qa/shared';

type EventSink = (event: JobEvent) => void;

function ev(
  step: string,
  message: string,
  level: JobEvent['level'] = 'info',
): JobEvent {
  return { ts: new Date().toISOString(), step, level, message };
}

/** Candidate iframe selectors for the card-number field, most common first. */
const CARD_NUMBER_FRAME_SELECTORS = [
  'iframe[name^="card-fields-number"]',
  'iframe[id^="card-fields-number"]',
  'iframe[title="Field container for: Card number"]',
  // Stripe Elements (used by some Shopify Payments configurations)
  'iframe[name^="__privateStripeFrame"]',
];

/**
 * Detect whether the current page has a payment iframe present.
 * Used purely as a checkout-flow checkpoint — "we reached the payment step".
 * Returns the FrameLocator if found, else null.
 */
export async function detectPaymentFrame(
  page: Page,
  emit: EventSink,
): Promise<FrameLocator | null> {
  for (const selector of CARD_NUMBER_FRAME_SELECTORS) {
    const frameLocator = page.frameLocator(selector);
    // A FrameLocator is lazy; probe it by trying to see *any* input inside.
    const probe = frameLocator.locator('input').first();
    try {
      await probe.waitFor({ state: 'attached', timeout: 2_000 });
      emit(
        ev(
          'payment.frame_detected',
          'Payment iframe detected — checkout reached the payment step.',
        ),
      );
      return frameLocator;
    } catch {
      // try next candidate
    }
  }
  emit(ev('payment.frame_absent', 'No payment iframe present on this page.'));
  return null;
}

/**
 * Field locators inside a Shopify card-fields iframe set.
 *
 * NOTE: each Shopify card field is typically its OWN iframe (number, expiry,
 * CVC, name are separate frames). This helper returns the per-frame locators.
 * It is provided for completeness / sandbox test-mode use only.
 */
export function shopifyCardFieldLocators(page: Page) {
  return {
    number: page
      .frameLocator('iframe[name^="card-fields-number"]')
      .locator('input[name="number"], input[autocomplete="cc-number"]'),
    expiry: page
      .frameLocator('iframe[name^="card-fields-expiry"]')
      .locator('input[name="expiry"], input[autocomplete="cc-exp"]'),
    cvc: page
      .frameLocator('iframe[name^="card-fields-verification_value"]')
      .locator('input[name="verification_value"], input[autocomplete="cc-csc"]'),
    name: page
      .frameLocator('iframe[name^="card-fields-name"]')
      .locator('input[name="name"], input[autocomplete="cc-name"]'),
  };
}

/**
 * Guard: refuse to fill payment fields unless the caller explicitly asserts
 * this is a sandbox / test-mode context AND passes a recognised PSP test card.
 *
 * This is intentionally strict. The MVP flow never calls this — it stops at the
 * review page. It exists so that IF someone later builds sandbox payment QA,
 * they have to go out of their way and the intent is auditable.
 */
const KNOWN_TEST_CARDS = new Set<string>([
  // Shopify Bogus Gateway test card.
  '1',
  // Common Stripe test card.
  '4242424242424242',
]);

export function assertSandboxTestCard(opts: {
  sandboxModeConfirmed: boolean;
  cardNumber: string;
}): void {
  if (!opts.sandboxModeConfirmed) {
    throw new Error(
      'Refusing to enter payment details: sandbox/test mode was not explicitly confirmed.',
    );
  }
  const digits = opts.cardNumber.replace(/\s+/g, '');
  if (!KNOWN_TEST_CARDS.has(digits)) {
    throw new Error(
      'Refusing to enter payment details: card number is not a recognised PSP test card. ' +
        'This tool never accepts real payment cards.',
    );
  }
}
