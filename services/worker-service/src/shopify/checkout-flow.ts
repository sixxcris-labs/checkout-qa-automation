/**
 * checkout-flow.ts — the Shopify checkout-QA flow.
 *
 * Orchestrates the full journey using ONLY the safe-action primitive:
 *
 *   storefront/product → add to cart → open cart → proceed to checkout
 *     → fill contact + shipping fields → continue → reach FINAL REVIEW page → STOP
 *
 * Every interaction goes through verify()/safeClick()/safeFill() — Find → Verify
 * → Act → Confirm. The flow NEVER clicks "Place Order". When it detects the
 * review page it returns control to the runner, which decides (based on the
 * job target and whether a human approval exists) whether to stop as `success`
 * or hold as `awaiting_approval`.
 *
 * Returns the outcome so the runner can set the final job status.
 */
import type { Page } from 'playwright';
import type { CheckoutJobInput, JobEvent } from '@checkout-qa/shared';
import {
  findFirstVisible,
  safeClick,
  safeFill,
  verify,
  makeEvent as ev,
} from '../automation/safe-action.js';
import { detectPaymentFrame } from './payment-iframe.js';
import {
  ADD_TO_CART,
  OPEN_CART,
  PROCEED_TO_CHECKOUT,
  CHECKOUT_FIELDS,
  CONTINUE_BUTTON,
  REVIEW_PAGE_MARKERS,
  PLACE_ORDER_BUTTON,
} from './selectors.js';

type EventSink = (event: JobEvent) => void;

/** What the flow reports back to the runner. */
export interface CheckoutFlowResult {
  /** True if the flow reached the final review page. */
  reachedReview: boolean;
  /** True if a payment iframe was detected (a checkout-step checkpoint). */
  paymentStepReached: boolean;
  /** Set if the flow stopped early because something could not be verified. */
  stoppedReason?: string;
}

/** A signal the runner can flip to ask the flow to abort at the next checkpoint. */
export interface CancellationToken {
  cancelled: boolean;
}

function checkCancelled(token: CancellationToken, emit: EventSink): void {
  if (token.cancelled) {
    emit(ev('flow.cancelled', 'Cancellation observed — stopping at safe checkpoint.', 'warn'));
    throw new FlowAbort('cancelled');
  }
}

/** Thrown to unwind the flow cleanly when stopping early. */
export class FlowAbort extends Error {
  constructor(public readonly reason: string) {
    super(`Flow aborted: ${reason}`);
    this.name = 'FlowAbort';
  }
}

export interface RunCheckoutFlowDeps {
  page: Page;
  input: CheckoutJobInput;
  emit: EventSink;
  /** Called at each checkpoint so the runner can snapshot the page. */
  checkpoint: (name: string) => Promise<void>;
  cancellation: CancellationToken;
}

/**
 * Run the Shopify checkout-QA flow.
 *
 * Throws FlowAbort for an expected early stop (cancellation, verification gate);
 * the runner translates that into a failed/cancelled job. Returns normally with
 * `reachedReview: true` when the review page is reached.
 */
export async function runShopifyCheckoutFlow(
  deps: RunCheckoutFlowDeps,
): Promise<CheckoutFlowResult> {
  const { page, input, emit, checkpoint, cancellation } = deps;
  const result: CheckoutFlowResult = { reachedReview: false, paymentStepReached: false };

  // --- 1. Navigate to the product / store --------------------------------
  const startUrl = input.productUrl ?? input.storeUrl;
  emit(ev('nav.start', `Navigating to ${startUrl}.`));
  await page.goto(startUrl, { waitUntil: 'domcontentloaded' });
  await checkpoint('landing');
  checkCancelled(cancellation, emit);

  // --- 2. Add to cart ----------------------------------------------------
  const addBtn = await findFirstVisible(page, ADD_TO_CART, emit, 'add-to-cart button');
  if (!addBtn) {
    result.stoppedReason = 'add-to-cart button not found';
    throw new FlowAbort(result.stoppedReason);
  }
  await safeClick(page, addBtn, emit, {
    label: 'add-to-cart button',
    // CONFIRM: a cart count badge updates, or the cart drawer opens, or the URL
    // moves to /cart. We accept any of these as proof the click took effect.
    confirm: async (p) => {
      const movedToCart = p.url().includes('/cart');
      if (movedToCart) return true;
      const drawer = p.locator('[data-cart-drawer], .cart-drawer, #CartDrawer');
      return drawer.first().isVisible().catch(() => false);
    },
    confirmLabel: 'item added to cart',
  });
  await checkpoint('added-to-cart');
  checkCancelled(cancellation, emit);

  // --- 3. Open the cart --------------------------------------------------
  if (!page.url().includes('/cart')) {
    const cartLink = await findFirstVisible(page, OPEN_CART, emit, 'cart link');
    if (cartLink) {
      await safeClick(page, cartLink, emit, {
        label: 'cart link',
        confirm: async (p) => p.url().includes('/cart'),
        confirmLabel: 'cart page opened',
      });
    } else {
      // Fall back to navigating directly — still a deliberate, logged action.
      emit(ev('nav.cart_fallback', 'Cart link not found; navigating to /cart directly.', 'warn'));
      const base = new URL(input.storeUrl);
      await page.goto(new URL('/cart', base).toString(), { waitUntil: 'domcontentloaded' });
    }
  }
  await checkpoint('cart');
  checkCancelled(cancellation, emit);

  // --- 4. Proceed to checkout -------------------------------------------
  const checkoutBtn = await findFirstVisible(
    page,
    PROCEED_TO_CHECKOUT,
    emit,
    'proceed-to-checkout button',
  );
  if (!checkoutBtn) {
    result.stoppedReason = 'proceed-to-checkout button not found';
    throw new FlowAbort(result.stoppedReason);
  }
  await safeClick(page, checkoutBtn, emit, {
    label: 'proceed-to-checkout button',
    // CONFIRM: Shopify checkout URLs — legacy /checkout, or Checkout Next /checkouts/cn/.
    confirm: async (p) => {
      await p.waitForLoadState('domcontentloaded').catch(() => undefined);
      const u = p.url();
      return u.includes('/checkouts/') || u.includes('/checkout');
    },
    confirmLabel: 'checkout page reached',
  });
  await checkpoint('checkout-loaded');
  checkCancelled(cancellation, emit);
  emit(
    ev('checkout.detected', 'On a Shopify checkout page.', 'info', {
      url: page.url(),
      isCheckoutNext: page.url().includes('/checkouts/cn/'),
    }),
  );

  // --- 5. Fill contact + shipping fields --------------------------------
  await fillCheckoutFields(page, input, emit);
  await checkpoint('checkout-filled');
  checkCancelled(cancellation, emit);

  // --- 6. Continue toward the review page -------------------------------
  // Shopify may have one or several intermediate steps. We advance up to a few
  // times, stopping as soon as the review-page markers appear.
  const MAX_CONTINUE_STEPS = 4;
  for (let step = 0; step < MAX_CONTINUE_STEPS; step++) {
    if (await isReviewPage(page, emit)) break;

    const continueBtn = await findFirstVisible(
      page,
      CONTINUE_BUTTON,
      emit,
      'continue button',
      1_500,
    );
    if (!continueBtn) {
      emit(ev('checkout.no_continue', 'No further continue button — checking for review page.'));
      break;
    }
    await safeClick(page, continueBtn, emit, {
      label: 'continue button',
      confirm: async (p) => {
        await p.waitForLoadState('domcontentloaded').catch(() => undefined);
        return true;
      },
      confirmLabel: 'advanced to next checkout step',
    });
    await checkpoint(`checkout-step-${step + 1}`);
    checkCancelled(cancellation, emit);
  }

  // --- 7. Are we at the final review page? ------------------------------
  // Detecting a payment iframe is a useful checkpoint signal but is not itself
  // the review page.
  const paymentFrame = await detectPaymentFrame(page, emit);
  result.paymentStepReached = paymentFrame !== null;

  if (await isReviewPage(page, emit)) {
    result.reachedReview = true;

    // Locate (NOT click) the place-order button purely to confirm the review
    // page rendered fully. The runner enforces the human-approval guardrail.
    const placeOrder = await findFirstVisible(
      page,
      PLACE_ORDER_BUTTON,
      emit,
      'place-order button',
      2_000,
    );
    if (placeOrder) {
      // Verify it — but DO NOT act on it.
      await verify(page, placeOrder, emit, { label: 'place-order button' }).catch(() => {
        emit(ev('review.place_order_unverified', 'Place-order button found but not verified.', 'warn'));
      });
      emit(
        ev(
          'review.reached',
          'Reached the final review page. STOPPING — will not place the order without explicit human approval.',
          'warn',
        ),
      );
    } else {
      emit(
        ev(
          'review.reached_no_button',
          'Review page markers present but place-order button not located.',
          'warn',
        ),
      );
    }
    await checkpoint('review-page');
  } else {
    result.stoppedReason = 'did not reach a recognisable review page';
    emit(ev('review.not_reached', result.stoppedReason, 'warn'));
    await checkpoint('flow-end-no-review');
  }

  return result;
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

/** Fill the contact + shipping fields, each via the safe-action primitive. */
async function fillCheckoutFields(
  page: Page,
  input: CheckoutJobInput,
  emit: EventSink,
): Promise<void> {
  const c = input.contact;

  // (selectorList, value, label, isSelect?)
  const fields: Array<[readonly string[], string | undefined, string, boolean]> = [
    [CHECKOUT_FIELDS.email, c.email, 'email field', false],
    [CHECKOUT_FIELDS.firstName, c.firstName, 'first-name field', false],
    [CHECKOUT_FIELDS.lastName, c.lastName, 'last-name field', false],
    [CHECKOUT_FIELDS.address1, c.address1, 'address line 1 field', false],
    [CHECKOUT_FIELDS.address2, c.address2, 'address line 2 field', false],
    [CHECKOUT_FIELDS.city, c.city, 'city field', false],
    [CHECKOUT_FIELDS.postalCode, c.postalCode, 'postal-code field', false],
    [CHECKOUT_FIELDS.phone, c.phone, 'phone field', false],
    // Selects:
    [CHECKOUT_FIELDS.country, c.country, 'country select', true],
    [CHECKOUT_FIELDS.region, c.region, 'region/state select', true],
  ];

  for (const [selectors, value, label, isSelect] of fields) {
    if (value === undefined || value === '') {
      emit(ev('fill.skip', `Skipping "${label}" — no value provided.`));
      continue;
    }
    const locator = await findFirstVisible(page, [...selectors], emit, label, 1_500);
    if (!locator) {
      // A missing optional field is a warning, not a failure. The runner decides
      // overall success; a checkout missing the email field would fail later
      // anyway when it can't reach review.
      emit(ev('fill.field_missing', `"${label}" not present on this checkout.`, 'warn'));
      continue;
    }

    if (isSelect) {
      // For <select>, Verify the element then selectOption. We try by value and
      // by label since Shopify uses ISO codes for country but full names vary.
      await verify(page, locator, emit, { label });
      emit(ev('act.select', `Selecting "${value}" in "${label}".`));
      const selected = await locator
        .first()
        .selectOption([{ value }, { label: value }])
        .then(() => true)
        .catch(() => false);
      if (selected) {
        emit(ev('confirm.ok', `Confirmed "${label}" selection.`));
      } else {
        emit(ev('confirm.failed', `Could not select "${value}" in "${label}".`, 'warn'));
      }
    } else {
      await safeFill(page, locator, emit, { label, value });
    }
  }
}

/** True if any review-page marker is currently visible. */
async function isReviewPage(page: Page, emit: EventSink): Promise<boolean> {
  for (const marker of REVIEW_PAGE_MARKERS) {
    const visible = await page
      .locator(marker)
      .first()
      .isVisible()
      .catch(() => false);
    if (visible) {
      emit(ev('review.marker_found', 'Review-page marker detected.', 'info', { marker }));
      return true;
    }
  }
  return false;
}
