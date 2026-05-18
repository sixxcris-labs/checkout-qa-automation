/**
 * store-adapters/nike.ts — everything Nike-specific in one place.
 *
 * Nike is NOT a Shopify store:
 *   - `/checkout` only renders with a real server-side cart; a direct hit is
 *     an empty shell (no inputs / forms / iframes).
 *   - The header carries "Checkout" chrome on every page, so generic
 *     text-based add-to-cart confirmation is a guaranteed false positive.
 *   - The bag drawer / `/cart` DOM is bespoke.
 *
 * This module is intentionally self-contained (its own visibility +
 * checkout-reached helpers) so the adapter registry can import it without a
 * dependency cycle back into the generic checkout code.
 */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page } from 'playwright';
import { makeEvent as ev } from '../safe-action.js';
import { artifactRoot } from '../artifacts.js';
import {
  trackedLocatorClick,
  type ClickMetricsRecorder,
} from '../../analytics/click-metrics.js';
import type {
  AddToCartConfirmation,
  CheckoutEntryResult,
  EventSink,
  StoreAdapter,
  VariantSelectionInput,
} from './types.js';

/* ---- Selectors ---------------------------------------------------------- */

/** Bag/cart drawer or modal scopes. */
const NIKE_BAG_SCOPES: readonly string[] = [
  // Nike-specific drawer test-IDs (most specific first).
  '[data-testid="cart-drawer"]',
  '[data-testid="bag-drawer"]',
  '[data-testid*="cart-panel" i]',
  '[data-testid*="bag-panel" i]',
  // Generic test-id fallbacks.
  '[data-testid*="cart" i]',
  '[data-testid*="bag" i]',
  // ARIA roles / labels.
  '[aria-label*="cart" i][role="dialog"]',
  '[aria-label*="bag" i][role="dialog"]',
  '[role="dialog"]:has-text("Bag")',
  '[role="dialog"]:has-text("Cart")',
  '[role="dialog"]:has-text("Checkout")',
  // Section/aside panels (Nike uses side-panel patterns).
  'aside:has-text("Checkout")',
  'section[aria-label*="bag" i]',
  'section[aria-label*="cart" i]',
  'aside[aria-label*="bag" i]',
  // Class-based fallbacks.
  '[class*="Bag" i]:has-text("Checkout")',
  '[class*="cart-notification" i]',
  '[class*="mini-cart" i]',
  '[class*="cartSlider" i]',
  '[class*="bag-drawer" i]',
  '.cart-drawer',
  '#CartDrawer',
];

/** Checkout-button selectors scoped inside a drawer or the /cart page. */
const NIKE_CHECKOUT_BUTTON: readonly string[] = [
  'a[href*="/checkout"]:has-text("Checkout")',
  'button:has-text("Checkout")',
  'button:has-text("Member Checkout")',
  'button:has-text("Guest Checkout")',
  '[data-testid*="checkout" i]',
  'a:has-text("Checkout")',
];

/** Signals (searched INSIDE a bag scope) that prove a real line item. */
const NIKE_BAG_ITEM_SIGNALS: readonly string[] = [
  // [data-testid*="item" i] removed — too broad, matches non-cart elements.
  '[data-testid*="cart-item" i]',
  '[data-testid*="line" i]',
  '[data-automation*="cart-item" i]',
  'text=/Size\\s/i',
  'text=/Qty/i',
  // img[alt] removed — matches product hero images, not line items.
  // text=/Subtotal/i removed — present in empty-bag order summary.
];

/**
 * Bag-count badge selectors.
 * Nike stores the count in the aria-label of the bag link:
 *   aria-label="Bag Items: 3"
 * Parsed by nikeReadCartCount with /Bag Items:\s*(\d+)/i.
 */
const NIKE_BAG_COUNT: readonly string[] = [
  'a[href$="/cart"]',                             // aria-label="Bag Items: N"
  'a[href*="/cart"][aria-label*="Bag Items" i]',  // belt-and-suspenders variant
];

/** Empty-bag markers on `/cart`. */
const NIKE_CART_EMPTY: readonly string[] = [
  'text=/There are no items in your bag/i',
  'text=/Your bag is empty/i',
  'text=/Looks like your bag is empty/i',
];

/**
 * Em/en-dash empty state: Nike renders the order-summary "Subtotal" row with
 * a dash instead of a price when the bag is empty. Detected as a heuristic
 * empty signal in addition to the explicit NIKE_CART_EMPTY text.
 */
const NIKE_EMPTY_SUBTOTAL_DASH: readonly string[] = [
  'text=/Subtotal\\s*[—–]\\s*$/i',
  ':is([data-testid*="summary" i],[class*="summary" i]):has-text("Subtotal"):has-text("—")',
];

/** Real-line-item markers on `/cart`. */
const NIKE_CART_LINE_ITEM: readonly string[] = [
  '[data-testid*="cart-item" i]',
  '[data-testid*="bag-item" i]',
  '[data-automation-id*="cart-item" i]',
  '[data-automation-id*="bag-item" i]',
  '[class*="item-card" i]:has-text("Size")',
  '[class*="cart-item" i]:has-text("Size")',
  '[class*="bag-item" i]:has-text("Size")',
  // li:has(a[href*="/t/"]) removed — also matches "You Might Also Like"
  // recommendation rows on the /cart page.
];

/** Header bag/cart entry points used by the active probe. */
const NIKE_BAG_LINK: readonly string[] = [
  // Modern Nike nav: button that opens the mini-cart side panel.
  '[data-testid="checkout-nav-bag-button"]',
  '[data-testid*="bag-button" i]',
  // Link-based bag icon variants.
  'a[href$="/cart"]',
  'a[href="/cart"]',
  'nav a[href*="/cart"]',
  'header a[href*="/cart"]',
  'a[href*="/cart"][aria-label*="bag" i]',
  'a[href*="/cart"][aria-label*="cart" i]',
  'a[href*="/cart"][aria-label*="item" i]',
  // Button-based bag icon variants.
  'button[aria-label*="bag" i]',
  'button[aria-label*="cart" i]',
  'button[aria-label*="item" i]',
  // Generic test-id / class fallbacks.
  '[data-testid="bag-link"]',
  '[data-qa="bag"]',
  '[class*="bag-icon" i]',
];

/** Bot-wall / throttle markers Nike serves under load or to automation. */
const NIKE_BLOCKED_MARKERS: readonly string[] = [
  'text=/Access Denied/i',
  'text=/unusual traffic/i',
  'text=/Pardon Our Interruption/i',
  'text=/are you a human/i',
  'text=/Request unsuccessful/i',
  'text=/Too Many Requests/i',   // 429 page text
  'text=/Service Unavailable/i', // 503 under load
];

/** Explicit "the item went in the bag" confirmation toast/heading. */
const NIKE_ADDED_CONFIRMATION: readonly string[] = [
  'text=/Added to Bag/i',
  'text=/Added to Cart/i',
  'text=/Added to your bag/i',
  'text=/Item added/i',
  '[data-testid*="added-to" i]',
  '[aria-label*="Added to Bag" i]',
  // Toast / notification panel selectors.
  '[data-testid*="notification" i]:has-text(/added/i)',
  '[data-testid="notification-banner"]',
  '[role="status"]:has-text(/added/i)',
  '[role="alert"]:has-text(/added/i)',
  '[aria-live="polite"]:has-text(/added/i)',
  '[aria-live="assertive"]:has-text(/added/i)',
  '[class*="toast" i]:has-text(/added/i)',
  '[class*="notification" i]:has-text(/added/i)',
  '[class*="snackbar" i]:has-text(/added/i)',
];

/** Product-title element rendered INSIDE a bag drawer / mini-cart. */
const NIKE_DRAWER_PRODUCT: readonly string[] = [
  '[data-testid="cart-drawer"] a[href*="/t/"]',
  '[role="dialog"] a[href*="/t/"]',
  '[data-testid*="cart-item" i] a[href*="/t/"]',
  '[data-testid*="cart" i] [data-testid*="title" i]',
  '[data-testid*="mini" i] [class*="title" i]',
];

/** Selected-size text rendered INSIDE a bag drawer / mini-cart line. */
const NIKE_DRAWER_SIZE: readonly string[] = [
  '[data-testid*="cart-item" i]:has-text("Size")',
  '[data-testid*="cart" i] [class*="size" i]',
  '[role="dialog"] [class*="size" i]',
];

/**
 * Anything inside a visible drawer that proves a real line item (not just
 * header checkout chrome): item rows, product title, or selected size.
 *
 * NIKE_CHECKOUT_BUTTON intentionally excluded — Nike renders a "Checkout"
 * button inside the bag drawer even when the bag is empty. It is not proof
 * of a line item and was causing false-positive confirmations.
 */
export const NIKE_DRAWER_CONTENT: readonly string[] = [
  ...NIKE_BAG_ITEM_SIGNALS,
  ...NIKE_DRAWER_PRODUCT,
  ...NIKE_DRAWER_SIZE,
];

/* ---- Self-contained helpers -------------------------------------------- */

function isCheckoutUrl(url: string): boolean {
  return url.includes('/checkout') || url.includes('/checkouts/');
}

async function waitForFirstVisible(
  scope: Page | Locator,
  selectors: readonly string[],
  timeoutMs: number,
): Promise<{ locator: Locator; selector: string } | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const selector of selectors) {
      const locator = scope.locator(selector).first();
      const visible = await locator.isVisible().catch(() => false);
      if (visible) return { locator, selector };
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

async function firstVisibleSelector(
  page: Page,
  selectors: readonly string[],
): Promise<string | null> {
  for (const selector of selectors) {
    const visible = await page
      .locator(selector)
      .first()
      .isVisible()
      .catch(() => false);
    if (visible) return selector;
  }
  return null;
}

/** Nike "looks like a checkout page now?" — URL or a contact/delivery field. */
async function waitForNikeCheckout(page: Page, timeoutMs = 8_000): Promise<boolean> {
  if (isCheckoutUrl(page.url())) return true;
  const hit = await waitForFirstVisible(
    page,
    [
      'input[type="email"]',
      'input[name*="email" i]',
      'input[name*="firstName" i]',
      'input[autocomplete="email"]',
      'text=/^Delivery$/i',
      'text=/^Contact$/i',
      'text=/^Payment$/i',
    ],
    timeoutMs,
  );
  return hit !== null || isCheckoutUrl(page.url());
}

/**
 * Best-effort product/style/size read for richer confirmation logs. Never
 * throws — diagnostics only.
 */
async function readNikeProductInfo(
  page: Page,
): Promise<{ title?: string; styleCode?: string; selectedSize?: string }> {
  const title = await page
    .locator('h1, [data-testid*="product-title" i]')
    .first()
    .textContent()
    .catch(() => null);
  const styleMatch = (await page
    .locator('text=/Style:?\\s*[A-Z0-9-]+/i')
    .first()
    .textContent()
    .catch(() => null))?.match(/Style:?\s*([A-Z0-9-]+)/i);
  const selectedSize = await page
    .locator('input[type="radio"]:checked')
    .first()
    .getAttribute('aria-label')
    .catch(() => null);
  return {
    title: title?.trim() || undefined,
    styleCode: styleMatch?.[1] || undefined,
    selectedSize: selectedSize?.trim() || undefined,
  };
}

/* ---- The adapter -------------------------------------------------------- */

/** Exported for re-use by callers that only need the URL test. */
export function isNikeStore(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'nike.com' || host.endsWith('.nike.com');
  } catch {
    return /(^|\.)nike\.com/i.test(url);
  }
}

// Exported so unit tests can verify the aria-label parsing directly.
export async function nikeReadCartCount(page: Page): Promise<number | null> {
  for (const selector of NIKE_BAG_COUNT) {
    const handle = page.locator(selector).first();
    const attached = await handle
      .waitFor({ state: 'attached', timeout: 250 })
      .then(() => true)
      .catch(() => false);
    if (!attached) continue;
    // Nike stores bag count in aria-label="Bag Items: N", not in a child span.
    const ariaLabel = await handle.getAttribute('aria-label').catch(() => null);
    const match = ariaLabel?.match(/Bag Items:\s*(\d+)/i);
    if (match) return Number.parseInt(match[1] as string, 10);
  }
  return null;
}

async function nikeDetectBlocked(
  page: Page,
): Promise<{ blocked: boolean; reason?: string }> {
  const hit = await firstVisibleSelector(page, NIKE_BLOCKED_MARKERS);
  return hit ? { blocked: true, reason: hit } : { blocked: false };
}

/** First visible selector within a scope (single pass, no internal polling). */
async function firstVisibleIn(
  scope: Page | Locator,
  selectors: readonly string[],
): Promise<{ locator: Locator; selector: string } | null> {
  for (const selector of selectors) {
    const locator = scope.locator(selector).first();
    const visible = await locator.isVisible().catch(() => false);
    if (visible) return { locator, selector };
  }
  return null;
}

/**
 * Decide whether the Nike bag is *empty* (add-to-bag did not persist), using
 * three signals in increasing cost:
 *   1. an explicit NIKE_CART_EMPTY text marker;
 *   2. an order-summary "Subtotal" row paired with an em/en-dash instead of a
 *      price (NIKE_EMPTY_SUBTOTAL_DASH);
 *   3. on a `/cart` URL: no `li:has(a[href*="/t/"])`-style line item after a
 *      1s settle.
 * A positive result is definitive — the caller returns
 * `nike_add_to_bag_empty_after_probe` rather than the vaguer
 * `nike_add_to_bag_unconfirmed`.
 */
async function nikeDetectEmptyBag(
  page: Page,
): Promise<{ empty: boolean; reason?: string }> {
  const marker = await firstVisibleIn(page, NIKE_CART_EMPTY);
  if (marker) return { empty: true, reason: `empty_marker:${marker.selector}` };

  const subtotalDash = await firstVisibleIn(page, NIKE_EMPTY_SUBTOTAL_DASH);
  if (subtotalDash) {
    return { empty: true, reason: `subtotal_dash:${subtotalDash.selector}` };
  }

  if (page.url().includes('/cart')) {
    await new Promise((r) => setTimeout(r, 2_000));
    const line = await firstVisibleIn(page, NIKE_CART_LINE_ITEM);
    if (!line) return { empty: true, reason: 'no_line_items_on_cart' };
  }

  return { empty: false };
}

/** Every selector in the list that is currently visible (for diagnostics). */
async function listVisibleSelectors(
  page: Page,
  selectors: readonly string[],
): Promise<string[]> {
  const hits: string[] = [];
  for (const selector of selectors) {
    const visible = await page
      .locator(selector)
      .first()
      .isVisible()
      .catch(() => false);
    if (visible) hits.push(selector);
  }
  return hits;
}

/** Raw bag-count aria-label (e.g. "Bag Items: 1") for diagnostics. */
async function nikeReadBagCountText(page: Page): Promise<string | null> {
  for (const selector of NIKE_BAG_COUNT) {
    const handle = page.locator(selector).first();
    const attached = await handle
      .waitFor({ state: 'attached', timeout: 250 })
      .then(() => true)
      .catch(() => false);
    if (!attached) continue;
    const ariaLabel = await handle.getAttribute('aria-label').catch(() => null);
    if (ariaLabel && /Bag Items:/i.test(ariaLabel)) return ariaLabel.trim();
  }
  return null;
}

/**
 * Capture diagnostics when add-to-bag confirmation is inconclusive: a
 * screenshot plus the visible drawer text, bag-count text, and the candidate
 * checkout / product elements we *could* see. Never throws.
 */
async function captureNikeConfirmDebug(
  page: Page,
  emit: EventSink,
  reason: string,
  before: number,
): Promise<void> {
  const data: Record<string, unknown> = { reason, url: page.url(), before };

  data.bagCountText = await nikeReadBagCountText(page).catch(() => null);

  const drawer = await firstVisibleIn(page, NIKE_BAG_SCOPES).catch(() => null);
  if (drawer) {
    data.drawerScope = drawer.selector;
    data.drawerText =
      (await drawer.locator.textContent().catch(() => null))?.trim().slice(0, 800) ??
      null;
  }

  data.checkoutCandidates = await listVisibleSelectors(page, NIKE_CHECKOUT_BUTTON).catch(
    () => [],
  );
  data.itemCandidates = await listVisibleSelectors(page, [
    ...NIKE_BAG_ITEM_SIGNALS,
    ...NIKE_CART_LINE_ITEM,
    ...NIKE_DRAWER_PRODUCT,
    ...NIKE_DRAWER_SIZE,
  ]).catch(() => []);

  // Screenshot — skipped automatically when running under the unit-test
  // FakePage (no screenshot()), so tests don't write files.
  if (typeof (page as { screenshot?: unknown }).screenshot === 'function') {
    try {
      const dir = join(artifactRoot, 'nike-debug');
      await mkdir(dir, { recursive: true });
      const path = join(dir, `${reason}-${Date.now()}.png`);
      await page.screenshot({ path });
      data.screenshot = path;
    } catch {
      data.screenshot = null;
    }
  } else {
    data.screenshot = null;
  }

  emit(
    ev(
      'nike.cart.confirm.debug_capture',
      'Captured Nike add-to-bag diagnostics (inconclusive confirmation).',
      'warn',
      data,
    ),
  );
}

/**
 * Confirm the item actually persisted in the Nike bag.
 *
 * Nike renders header "Checkout" chrome on every page, so checkout text ALONE
 * is never proof. We poll briefly (the mini-cart animates in) for a *strong*
 * signal — bag-count increment, an explicit "Added to Bag" toast, a real line
 * item / product title / selected size inside a visible drawer, or a
 * /cart|/checkout URL. Only if none appear and we still see checkout text do
 * we report `checkout_text_only` (uncertain) with a debug capture.
 *
 * The passive poll only observes. If it is inconclusive, the active probe
 * opens the bag via the header bag link ONLY (never checkout/submit) and,
 * on failure, navigates back to the pre-probe product page so the runner's
 * adaptive retry is unaffected. The Place Order / Submit Payment guardrail
 * is upheld here by construction.
 */
async function nikeConfirmAddToCart(
  page: Page,
  emit: EventSink,
  previousCartCount?: number | null,
): Promise<AddToCartConfirmation> {
  emit(ev('nike.cart.confirm.start', 'Checking whether the item persisted in the Nike bag.'));

  const blocked = await nikeDetectBlocked(page);
  if (blocked.blocked) {
    emit(
      ev('nike.cart.confirm.blocked', 'Nike served a block/throttle page.', 'error', {
        reason: blocked.reason,
        url: page.url(),
      }),
    );
    return { success: false, signals: ['blocked'] };
  }

  // 429 rate-limit check: Nike's cart API silently returns 429 without
  // rendering visible page text. Check page title / body text as a last
  // resort — this catches cases where Nike surfaces the 429 as a page.
  // Wrapped in try/catch so unit-test FakePage (no evaluate()) is unaffected.
  let has429 = false;
  try {
    has429 = await page.evaluate(() =>
      document.title.includes('429') ||
      document.title.toLowerCase().includes('too many') ||
      (document.body?.innerText ?? '').includes('Too Many Requests'),
    );
  } catch {
    // evaluate not available (unit-test FakePage) or evaluation failed.
  }

  if (has429) {
    emit(
      ev('nike.cart.confirm.rate_limited', 'Nike returned 429 — cart API rate-limited.', 'error', {
        url: page.url(),
      }),
    );
    return { success: false, signals: ['nike_rate_limited'] };
  }

  const url = page.url();
  if (isCheckoutUrl(url) || url.includes('/cart')) {
    emit(
      ev('nike.cart.confirm.item_signal_found', 'On Nike cart/checkout URL after add-to-bag.', 'info', {
        url,
        signal: 'nike_url',
      }),
    );
    return { success: true, signals: ['nike_url'] };
  }

  // The active probe may navigate (clicking the bag link → /cart). On any
  // probe FAILURE we navigate back to this pre-probe product page so the
  // runner's adaptive retry can re-click Add to Bag and the follow-up
  // confirmAddToCart does not false-positive on the /cart URL. Success
  // returns deliberately do NOT restore — the runner proceeds to checkout.
  const preProbeUrl = url;
  const restorePreProbeUrl = async (): Promise<void> => {
    if (page.url() === preProbeUrl) return;
    emit(
      ev(
        'nike.cart.probe.restore_url',
        'Probe navigated away — returning to the product page so adaptive retry is unaffected.',
        'info',
        { from: page.url(), to: preProbeUrl },
      ),
    );
    await page
      .goto(preProbeUrl, { waitUntil: 'domcontentloaded' })
      .catch(() => undefined);
  };

  const before = previousCartCount ?? 0;
  // 400ms settle: Nike's mini-cart drawer animates in (~300ms) and the bag-count
  // badge updates asynchronously after the add-to-bag response. Checking before
  // this window produces false "no signal" results.
  await new Promise((r) => setTimeout(r, 400));

  const deadline = Date.now() + 6_000;
  let sawCheckoutText = false;
  let sawDrawer = false;

  while (Date.now() < deadline) {
    // 0. Nike Error Modal Detection
    const errorModal = page.locator('[role="dialog"], [aria-modal="true"], dialog').filter({
      hasText: /we had an issue with your request|try refreshing the page|\berror\b|something went wrong|unable to add|could not add|item is no longer available|out of stock/i
    }).first();

    if (await errorModal.isVisible().catch(() => false)) {
      const textContent = await errorModal.textContent().catch(() => '') || '';
      const modalTitle = await errorModal.locator('h1, h2, h3, header, [class*="title" i]').first().textContent().catch(() => 'Error') || 'Error';
      const modalButtons = await errorModal.locator('button').allTextContents().catch(() => []);
      const info = await readNikeProductInfo(page).catch(() => ({}));
      
      const addToBagBtn = page.locator('button').filter({ hasText: /Add to (Bag|Cart)/i }).first();
      const addToBagButtonText = await addToBagBtn.textContent().catch(() => undefined);

      const data: Record<string, unknown> = {
        nikeFailureType: 'nike_add_to_bag_error_modal',
        modalTitle: modalTitle.trim(),
        modalText: textContent.trim(),
        modalButtons: modalButtons.map(b => b.trim()).filter(Boolean),
        selectedSize: ('selectedSize' in info ? info.selectedSize : undefined),
        currentUrl: page.url(),
        addToBagButtonText: addToBagButtonText?.trim(),
        signal: 'nike_add_to_bag_error_modal'
      };

      try {
        const dir = join(artifactRoot, 'nike-debug');
        await mkdir(dir, { recursive: true });
        const path = join(dir, `nike-error-modal-${Date.now()}.png`);
        await page.screenshot({ path });
        data.screenshot = path;
      } catch {
        // Screenshot failed, but we still emit the diagnostic event
      }

      emit(ev('nike.cart.confirm.error_modal', 'Nike Add to Bag failed with an error modal.', 'error', data));
      return { success: false, signals: ['nike_add_to_bag_error_modal'] };
    }

    // 1. Bag-count badge incremented — definitive on its own.
    const count = await nikeReadCartCount(page).catch(() => null);
    if (count !== null && count > before) {
      emit(
        ev('nike.cart.confirm.bag_count', 'Nike bag count increased after add-to-bag.', 'info', {
          before,
          after: count,
          signal: 'cart_count_changed',
        }),
      );
      return { success: true, signals: ['cart_count_changed'] };
    }

    // 2. Explicit "Added to Bag" confirmation toast/heading.
    const added = await firstVisibleIn(page, NIKE_ADDED_CONFIRMATION);
    if (added) {
      emit(
        ev('nike.cart.confirm.added_text', 'Nike confirmed the item was added to the bag.', 'info', {
          selector: added.selector,
          signal: 'added_to_bag_text',
        }),
      );
      return { success: true, signals: ['added_to_bag_text'] };
    }

    // 3. Visible bag drawer/modal that actually contains a line item,
    //    product title, selected size, or a scoped checkout button.
    //    A bare header bag icon won't contain any NIKE_DRAWER_CONTENT.
    const drawer = await firstVisibleIn(page, NIKE_BAG_SCOPES);
    if (drawer) {
      sawDrawer = true;
      const content = await firstVisibleIn(drawer.locator, NIKE_DRAWER_CONTENT);
      if (content) {
        const info = await readNikeProductInfo(page).catch(() => ({}));
        emit(
          ev('nike.cart.confirm.item_signal_found', 'Item signal found inside Nike bag drawer.', 'info', {
            scope: drawer.selector,
            selector: content.selector,
            signal: 'nike_drawer_item',
            ...info,
          }),
        );
        return { success: true, signals: ['nike_drawer_item'] };
      }
    }

    // 4. Page-level cart line item (e.g. redirected to a bag view).
    const line = await firstVisibleIn(page, NIKE_CART_LINE_ITEM);
    if (line) {
      emit(
        ev('nike.cart.confirm.item_signal_found', 'Nike cart line item visible.', 'info', {
          selector: line.selector,
          signal: 'nike_cart_line',
        }),
      );
      return { success: true, signals: ['nike_cart_line'] };
    }

    // Weak signal — tracked, never sufficient alone.
    if (!sawCheckoutText) {
      sawCheckoutText = (await firstVisibleIn(page, ['text=/Checkout/i'])) !== null;
    }

    await new Promise((r) => setTimeout(r, 200));
  }

  // ----------------------------------------------------------------------
  // Active probe (Change 1). The passive 4s poll found no strong signal —
  // Nike frequently does not auto-open the bag drawer. Open the bag via the
  // header link ONLY (never checkout/submit) and re-check for real content.
  // A failed probe is never fatal; it just doesn't help.
  // ----------------------------------------------------------------------
  let probeRan = false;
  let probeReason = 'skipped';

  try {
    probeRan = true;
    emit(
      ev('nike.cart.probe.start', 'Passive poll inconclusive — actively probing the Nike bag.', 'info', {
        reason: sawCheckoutText ? 'checkout_text_only' : 'no_signal',
        sawDrawer,
      }),
    );

    const bagLink = await firstVisibleIn(page, NIKE_BAG_LINK);
    if (!bagLink) {
      probeReason = 'skipped';
      emit(
        ev('nike.cart.probe.no_bag_link', 'No visible Nike bag/cart link to probe.', 'warn', {
          url: page.url(),
        }),
      );
    } else {
      const clicked = await trackedLocatorClick(page, bagLink.locator, {
        label: 'nike-probe-bag-link',
        purpose: 'probe_bag',
        selector: bagLink.selector,
        timeout: 5_000,
      })
        .then(() => true)
        .catch(() => false);

      if (clicked) {
        emit(
          ev('nike.cart.probe.bag_link_clicked', 'Opened the Nike bag via the header link.', 'info', {
            selector: bagLink.selector,
          }),
        );
      } else {
        emit(
          ev('nike.cart.probe.bag_link_click_failed', 'Failed to click the Nike bag link.', 'warn', {
            selector: bagLink.selector,
          }),
        );
      }

      // Bounded race: a /cart URL OR a bag scope becoming visible, else
      // timeout. The URL is polled (not page.waitForURL) so the wait stays
      // bounded and does not depend on a navigation event firing.
      // 4s (up from 3s): Nike's side-panel animation and SPA navigation both
      // need extra time on first product visit.
      const raceDeadline = Date.now() + 4_000;
      let raced = false;
      while (Date.now() < raceDeadline) {
        if (page.url().includes('/cart')) {
          probeReason = 'cart_url';
          emit(
            ev('nike.cart.probe.cart_url', 'Probe landed on a Nike /cart URL.', 'info', {
              url: page.url(),
            }),
          );
          raced = true;
          break;
        }
        const openedScope = await firstVisibleIn(page, NIKE_BAG_SCOPES);
        if (openedScope) {
          probeReason = 'drawer_opened';
          emit(
            ev('nike.cart.probe.drawer_opened', 'Probe opened a Nike bag drawer/scope.', 'info', {
              scope: openedScope.selector,
            }),
          );
          raced = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      if (!raced) {
        probeReason = 'timeout';
        emit(
          ev('nike.cart.probe.timeout', 'Probe saw no /cart URL or bag scope within 3s.', 'warn', {
            url: page.url(),
          }),
        );
      }
    }

    // Post-probe checks, in order. First hit wins.

    // (a) Empty bag — definitive failure (don't proceed to checkout).
    const emptyState = await nikeDetectEmptyBag(page);
    if (emptyState.empty) {
      emit(
        ev(
          'nike.cart.probe.empty',
          'Nike bag is empty after probe — add-to-bag did not persist.',
          'error',
          { reason: emptyState.reason, url: page.url() },
        ),
      );
      await restorePreProbeUrl();
      return { success: false, signals: ['nike_add_to_bag_empty_after_probe'] };
    }

    // (b) "Added to Bag" toast / notification that appeared post-probe.
    const probedToast = await firstVisibleIn(page, NIKE_ADDED_CONFIRMATION);
    if (probedToast) {
      emit(
        ev('nike.cart.probe.added_toast', 'Probe found an added-to-bag notification.', 'info', {
          selector: probedToast.selector,
        }),
      );
      return { success: true, signals: ['nike_probed_added_toast'] };
    }

    // (c) Drawer with real content.
    const probedDrawer = await firstVisibleIn(page, NIKE_BAG_SCOPES);
    if (probedDrawer) {
      const content = await firstVisibleIn(probedDrawer.locator, NIKE_DRAWER_CONTENT);
      if (content) {
        emit(
          ev(
            'nike.cart.probe.drawer_item_found',
            'Probe found a real line item in the Nike bag drawer.',
            'info',
            { scope: probedDrawer.selector, selector: content.selector },
          ),
        );
        return { success: true, signals: ['nike_probed_drawer_item'] };
      }
    }

    // (d) Page-level cart line item.
    const probedLine = await firstVisibleIn(page, NIKE_CART_LINE_ITEM);
    if (probedLine) {
      emit(
        ev('nike.cart.probe.line_item_found', 'Probe found a Nike cart line item.', 'info', {
          selector: probedLine.selector,
        }),
      );
      return { success: true, signals: ['nike_probed_cart_line'] };
    }

    // (e) Bag-count delta.
    const probedCount = await nikeReadCartCount(page).catch(() => null);
    if (probedCount !== null && probedCount > before) {
      emit(
        ev('nike.cart.probe.bag_count', 'Nike bag count increased after probe.', 'info', {
          before,
          after: probedCount,
        }),
      );
      return { success: true, signals: ['nike_probed_bag_count'] };
    }
  } catch (err) {
    emit(
      ev('nike.cart.probe.error', 'Nike bag probe threw — treating as inconclusive.', 'warn', {
        message: String(err),
      }),
    );
  }

  // No strong signal after polling AND probe. Capture diagnostics and report
  // the precise terminal state (Change 2).

  // If the bag is now detectably empty (explicit marker, Subtotal em-dash,
  // or no /cart line items), that's a precise failure — prefer it over the
  // vaguer "unconfirmed".
  const terminalEmpty = await nikeDetectEmptyBag(page);
  if (terminalEmpty.empty) {
    await captureNikeConfirmDebug(page, emit, 'empty', before);
    emit(
      ev(
        'nike.cart.confirm.empty',
        'Nike bag confirmed empty — add-to-bag did not persist.',
        'error',
        { url, reason: terminalEmpty.reason, probeRan, probeReason },
      ),
    );
    await restorePreProbeUrl();
    return { success: false, signals: ['nike_add_to_bag_empty_after_probe'] };
  }

  if (sawCheckoutText || sawDrawer) {
    await captureNikeConfirmDebug(page, emit, 'checkout_text_only', before);
    emit(
      ev(
        'nike.cart.confirm.unconfirmed',
        'Nike add-to-bag could not be confirmed after polling + probe.',
        'warn',
        { url, signal: 'nike_add_to_bag_unconfirmed', sawDrawer, probeRan, probeReason },
      ),
    );
    await restorePreProbeUrl();
    return {
      success: false,
      // `checkout_text_only` retained as a secondary signal only when that
      // condition actually held — preserves backward-compat for consumers
      // matching on it.
      signals: sawCheckoutText
        ? ['nike_add_to_bag_unconfirmed', 'checkout_text_only']
        : ['nike_add_to_bag_unconfirmed'],
    };
  }

  await captureNikeConfirmDebug(page, emit, 'no_signal', before);
  emit(
    ev('nike.cart.confirm.failed', 'No Nike add-to-bag success signal detected.', 'error', {
      probeRan,
      probeReason,
    }),
  );
  await restorePreProbeUrl();
  return { success: false, signals: ['nike_add_to_bag_unconfirmed'] };
}

async function nikeEnterCheckout(
  page: Page,
  storeUrl: string,
  emit: EventSink,
  clickMetrics?: ClickMetricsRecorder,
): Promise<CheckoutEntryResult> {
  const baseUrl = storeUrl.replace(/\/$/, '');

  // 1. Bag drawer / modal that opened after add-to-bag.
  emit(ev('nike.checkout.drawer_search_start', 'Waiting for Nike bag drawer / modal.', 'info'));
  const drawerHit = await waitForFirstVisible(page, NIKE_BAG_SCOPES, 4_000);
  if (drawerHit) {
    const buttonHit = await waitForFirstVisible(drawerHit.locator, NIKE_CHECKOUT_BUTTON, 2_000);
    if (buttonHit) {
      emit(
        ev('nike.checkout.drawer_button_found', 'Found Checkout button inside Nike bag drawer.', 'info', {
          scope: drawerHit.selector,
          selector: buttonHit.selector,
        }),
      );
      const clicked = await trackedLocatorClick(page, buttonHit.locator, {
        recorder: clickMetrics,
        label: 'nike-checkout-drawer',
        purpose: 'enter_checkout',
        selector: buttonHit.selector,
        timeout: 5_000,
      })
        .then(() => true)
        .catch(() => false);
      if (clicked) {
        emit(
          ev('nike.checkout.drawer_button_clicked', 'Clicked Checkout button in Nike drawer.', 'info', {
            selector: buttonHit.selector,
          }),
        );
        await page.waitForLoadState('domcontentloaded').catch(() => undefined);
        if (await waitForNikeCheckout(page, 8_000)) return { reached: true };
      }
    }
  }

  // 2. /cart page fallback.
  emit(
    ev('nike.checkout.cart_fallback_start', 'Bag drawer did not lead to checkout — opening /cart.', 'warn', {
      url: `${baseUrl}/cart`,
    }),
  );
  await page.goto(`${baseUrl}/cart`, { waitUntil: 'domcontentloaded' }).catch(() => undefined);

  // Before clicking Checkout, make sure the bag actually has a line item.
  const emptyRace = await waitForFirstVisible(
    page,
    [...NIKE_CART_EMPTY, ...NIKE_CART_LINE_ITEM],
    3_000,
  );
  if (emptyRace && NIKE_CART_EMPTY.includes(emptyRace.selector)) {
    emit(
      ev(
        'nike.cart.confirm.cart_empty',
        'Nike /cart is empty — add-to-bag did not persist the item.',
        'error',
        { url: page.url(), selector: emptyRace.selector },
      ),
    );
    return { reached: false, cartEmpty: true };
  }

  const cartHit = await waitForFirstVisible(page, NIKE_CHECKOUT_BUTTON, 5_000);
  if (cartHit) {
    emit(
      ev('nike.checkout.cart_button_found', 'Found Checkout button on Nike /cart page.', 'info', {
        selector: cartHit.selector,
      }),
    );
    const clicked = await trackedLocatorClick(page, cartHit.locator, {
      recorder: clickMetrics,
      label: 'nike-checkout-cart',
      purpose: 'enter_checkout',
      selector: cartHit.selector,
      timeout: 5_000,
    })
      .then(() => true)
      .catch(() => false);
    if (clicked) {
      emit(
        ev('nike.checkout.cart_button_clicked', 'Clicked Checkout button on /cart page.', 'info', {
          selector: cartHit.selector,
        }),
      );
      await page.waitForLoadState('domcontentloaded').catch(() => undefined);
      if (await waitForNikeCheckout(page, 8_000)) return { reached: true };
    }
  }

  emit(
    ev(
      'nike.checkout.empty_or_blocked',
      'Nike checkout could not be entered through drawer or /cart.',
      'error',
      { url: page.url() },
    ),
  );
  return { reached: false };
}

/* ---- Variant (size) selection ------------------------------------------ */

/**
 * Nike sizes are NOT buttons. Each size is a hidden radio input paired with a
 * visible <label for="..."> inside a `[data-testid="pdp-grid-selector-item"]`
 * cell, e.g.:
 *
 *   <input id="grid-selector-input-11" name="grid-selector-input"
 *          type="radio" value="11">
 *   <label for="grid-selector-input-11">M 11 / W 12.5</label>
 *
 * You must click the LABEL, not the hidden input, then verify the radio
 * flipped to checked. Generic button/`input[name=...]` selectors do not work.
 */
interface NikeSizeOption {
  text: string | null;
  inputId: string | null;
  inputName: string | null;
  value: string | null;
  checked: boolean;
  disabled: boolean;
  selector: string | null;
}

/** Extract size options, scoped to the MAIN product container so
 *  "Complete the Look" / recommendation grids don't bleed in. */
async function extractNikeSizeOptions(page: Page): Promise<NikeSizeOption[]> {
  return page
    .evaluate(() => {
      const root: ParentNode =
        document.querySelector('[data-testid="product-details"]') ??
        document.querySelector('#pdp') ??
        document.querySelector('main') ??
        document;
      return Array.from(
        root.querySelectorAll('[data-testid="pdp-grid-selector-item"]'),
      )
        .map((item) => {
          const input = item.querySelector(
            'input[type="radio"]',
          ) as HTMLInputElement | null;
          const label = item.querySelector('label') as HTMLElement | null;
          const className =
            typeof item.className === 'string' ? item.className : '';
          return {
            text: label?.innerText?.trim() ?? null,
            inputId: input?.id ?? null,
            inputName: input?.name ?? null,
            value: input?.value ?? null,
            checked: input?.checked ?? false,
            disabled:
              (input?.disabled ?? false) ||
              item.getAttribute('aria-disabled') === 'true' ||
              className.includes('disabled'),
            selector: input?.id
              ? `label[for="${CSS.escape(input.id)}"]`
              : null,
          };
        })
        .filter((x) => x.text && x.selector);
    })
    .catch(() => [] as NikeSizeOption[]);
}

function normalizeSize(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Nike size labels use a dual-gender format: "M 9 / W 10.5".
 * After normalization that becomes "m 9 / w 10 5". A plain equality check
 * against the user-requested size (e.g. "9") will never match.
 *
 * Strategy:
 *   1. Exact whole-label match (fast path, handles simple stores).
 *   2. Token match: split label by whitespace / slash and check whether the
 *      requested size (as a single token, e.g. "9") is present. This correctly
 *      picks "m 9 / w 10 5" for request "9" without false-positiving on
 *      size 10 or size 5.
 *   3. Multi-token (e.g. "10 5" for 10.5): substring check on the full label.
 *
 * Exported so the unit-test suite can verify the matching logic directly
 * without spinning up a Playwright browser.
 */
export function nikeTokenSizeMatch(labelNorm: string, sizeNorm: string): boolean {
  if (labelNorm === sizeNorm) return true;
  const labelTokens = labelNorm.split(/[\s/]+/).filter(Boolean);
  const sizeTokens = sizeNorm.split(/[\s/]+/).filter(Boolean);
  if (sizeTokens.length === 1) {
    // Single token e.g. "9" — must be an exact token in the label.
    return labelTokens.includes(sizeTokens[0] as string);
  }
  // Multi-token e.g. "10 5" (for 10.5) — must appear as a contiguous substring.
  return labelNorm.includes(sizeNorm);
}

/** Escape a value for use inside an `[id="..."]` attribute selector. */
function attrEscape(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

async function nikeSelectVariant(
  page: Page,
  input: VariantSelectionInput,
  emit: EventSink,
  clickMetrics?: ClickMetricsRecorder,
): Promise<boolean> {
  emit(
    ev('nike.variant.start', 'Selecting Nike size variant.', 'info', {
      mode: input.variantMode,
      requestedOptions: input.variantOptions ?? null,
    }),
  );

  await page
    .locator('[data-testid="pdp-grid-selector-item"]')
    .first()
    .waitFor({ state: 'attached', timeout: 5_000 })
    .catch(() => undefined);

  const options = await extractNikeSizeOptions(page);
  if (options.length === 0) {
    emit(
      ev('nike.variant.grid_not_found', 'Nike size grid not found on the product page.', 'warn', {
        url: page.url(),
      }),
    );
    return false;
  }
  emit(
    ev('nike.variant.grid_detected', `Nike size grid detected (${options.length} options).`, 'info', {
      count: options.length,
      options: options.map((o) => ({
        text: o.text,
        value: o.value,
        disabled: o.disabled,
        checked: o.checked,
      })),
    }),
  );

  // Requested sizes: any variantOptions key matching /size/i, else (override
  // mode) any provided value.
  const vo = input.variantOptions ?? {};
  const requested: string[] = [];
  for (const [k, v] of Object.entries(vo)) {
    if (v && /size/i.test(k)) requested.push(String(v));
  }
  if (requested.length === 0 && input.variantMode === 'override') {
    for (const v of Object.values(vo)) if (v) requested.push(String(v));
  }

  const selectable = options.filter((o) => !o.disabled);

  let chosen: NikeSizeOption | undefined;
  let method = '';

  if (requested.length > 0) {
    for (const req of requested) {
      const rn = normalizeSize(req);
      // 1) Exact whole-label match.
      chosen = selectable.find((o) => o.text != null && normalizeSize(o.text) === rn);
      if (chosen) {
        method = 'label_exact';
        break;
      }
      // 2) Exact input-value match.
      chosen = selectable.find((o) => o.value != null && normalizeSize(o.value) === rn);
      if (chosen) {
        method = 'value_exact';
        break;
      }
      // 3) Token / dual-gender match: "9" hits "M 9 / W 10.5" (→ "m 9 / w 10 5").
      chosen = selectable.find((o) => o.text != null && nikeTokenSizeMatch(normalizeSize(o.text), rn));
      if (chosen) {
        method = 'label_token';
        break;
      }
      chosen = selectable.find((o) => o.value != null && nikeTokenSizeMatch(normalizeSize(o.value), rn));
      if (chosen) {
        method = 'value_token';
        break;
      }
    }
    if (!chosen) {
      emit(
        ev('nike.variant.no_match', 'Requested Nike size not available.', 'error', {
          requested,
          available: options.map((o) => ({ text: o.text, value: o.value, disabled: o.disabled })),
        }),
      );
      return false;
    }
  } else {
    const already = options.find((o) => o.checked && !o.disabled);
    if (already) {
      emit(
        ev('nike.variant.already_selected', 'A Nike size is already selected.', 'info', {
          text: already.text,
          value: already.value,
        }),
      );
      return true;
    }
    chosen = selectable[0];
    method = 'auto_first';
    if (!chosen) {
      emit(
        ev('nike.variant.no_selectable', 'No selectable Nike size (all disabled).', 'error', {
          available: options.map((o) => o.text),
        }),
      );
      return false;
    }
  }

  emit(
    ev('nike.variant.matched', `Matched Nike size "${chosen.text}".`, 'info', {
      method,
      text: chosen.text,
      value: chosen.value,
      inputId: chosen.inputId,
      selector: chosen.selector,
    }),
  );

  // Click the LABEL (the hidden radio is not directly clickable).
  const label = page.locator(chosen.selector as string).first();
  await label.scrollIntoViewIfNeeded().catch(() => undefined);
  const clicked = await trackedLocatorClick(page, label, {
    recorder: clickMetrics,
    label: `nike-size-${chosen.value ?? chosen.text ?? 'option'}`,
    purpose: 'variant_select',
    selector: chosen.selector as string,
    timeout: 5_000,
  })
    .then(() => true)
    .catch(() => false);
  if (!clicked) {
    emit(
      ev('nike.variant.click_failed', 'Failed to click Nike size label.', 'error', {
        selector: chosen.selector,
      }),
    );
    return false;
  }
  emit(
    ev('nike.variant.clicked', 'Clicked Nike size label.', 'info', {
      selector: chosen.selector,
    }),
  );

  // Verify the paired radio actually became checked.
  if (!chosen.inputId) return true;
  const radioSelector = `input[id="${attrEscape(chosen.inputId)}"]`;
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const isChecked = await page
      .locator(radioSelector)
      .first()
      .isChecked()
      .catch(() => false);
    if (isChecked) {
      emit(
        ev('nike.variant.verified', `Nike size "${chosen.text}" is selected.`, 'info', {
          inputId: chosen.inputId,
          value: chosen.value,
        }),
      );
      return true;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  emit(
    ev('nike.variant.verify_failed', 'Nike size label clicked but the radio never checked.', 'error', {
      inputId: chosen.inputId,
    }),
  );
  return false;
}

export const nikeAdapter: StoreAdapter = {
  name: 'nike',
  matches: isNikeStore,
  readCartCount: nikeReadCartCount,
  confirmAddToCart: nikeConfirmAddToCart,
  enterCheckout: nikeEnterCheckout,
  selectVariant: nikeSelectVariant,
  detectBlocked: nikeDetectBlocked,
};
