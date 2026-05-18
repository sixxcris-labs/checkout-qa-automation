import type { Locator, Page } from 'playwright';
import type { JobEvent } from '@checkout-qa/shared';
import { makeEvent as ev } from '../automation/safe-action.js';
import {
  trackedLocatorClick,
  type ClickMetricsRecorder,
} from '../analytics/click-metrics.js';
import {
  CART_DRAWER,
  CART_DRAWER_SCOPES,
  CART_SUCCESS_TEXT,
  CART_COUNT,
  PROCEED_TO_CHECKOUT,
} from './selectors.js';
import { resolveStoreAdapter } from '../automation/store-adapters/index.js';

// Re-exported so existing importers (checkout-flow, tests) keep working even
// though the canonical implementation now lives in the Nike adapter.
export { isNikeStore } from '../automation/store-adapters/index.js';

type Checkpoint = (name: string) => Promise<void>;

type EventSink = (event: JobEvent) => void;

export interface AddToCartConfirmation {
  success: boolean;
  signals: string[];
}

/**
 * Side-channel the Nike checkout-entry path writes to so the caller can tell
 * "couldn't find a checkout button" apart from "Nike never persisted the
 * item" and surface a precise error. Ref-param pattern, matching the
 * existing `result.stoppedReason` style elsewhere in the flow.
 */
export interface NikeEntryOutcome {
  cartEmpty?: boolean;
}

function isCheckoutUrl(url: string): boolean {
  return url.includes('/checkout') || url.includes('/checkouts/');
}

async function firstVisibleSelector(page: Page, selectors: readonly string[]): Promise<string | null> {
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

/**
 * Read the cart-count badge if one is present. Each candidate selector is
 * checked with a tight 250ms timeout; without that, missing selectors burn
 * the context's 15s default each, and the worker ate ~60s here on stores
 * with no cart badge at all.
 */
async function readCartCount(page: Page): Promise<number | null> {
  for (const selector of CART_COUNT) {
    const handle = page.locator(selector).first();
    // Short-circuit: skip selectors whose element isn't already in the DOM.
    const attached = await handle
      .waitFor({ state: 'attached', timeout: 250 })
      .then(() => true)
      .catch(() => false);
    if (!attached) continue;
    const text = await handle.textContent({ timeout: 250 }).catch(() => null);
    const match = text?.match(/\d+/);
    if (match) return Number.parseInt(match[0], 10);
  }
  return null;
}

export async function confirmAddToCart(
  page: Page,
  emit: EventSink,
  previousCartCount?: number | null,
  storeUrl?: string,
): Promise<AddToCartConfirmation> {
  // Store-specific confirmation (e.g. Nike) is owned by its adapter. The
  // generic Shopify-style pipeline below handles everything else.
  const adapter =
    resolveStoreAdapter(storeUrl) ?? resolveStoreAdapter(page.url());
  if (adapter) {
    return adapter.confirmAddToCart(page, emit, previousCartCount);
  }

  emit(ev('add_to_cart.confirm.start', 'Checking whether add-to-cart succeeded.'));

  const url = page.url();
  if (isCheckoutUrl(url)) {
    emit(ev('add_to_cart.confirm.checkout_url', 'Add-to-cart reached checkout.', 'info', { url }));
    return { success: true, signals: ['checkout_url'] };
  }
  if (url.includes('/cart')) {
    emit(ev('add_to_cart.confirm.cart_url', 'Add-to-cart reached the cart page.', 'info', { url }));
    return { success: true, signals: ['cart_url'] };
  }

  const drawerSelector = await firstVisibleSelector(page, CART_DRAWER);
  if (drawerSelector) {
    emit(
      ev('add_to_cart.confirm.drawer_detected', 'Cart drawer/dialog detected.', 'info', {
        selector: drawerSelector,
      }),
    );
    return { success: true, signals: ['cart_drawer'] };
  }

  const checkoutSelector = await firstVisibleSelector(page, PROCEED_TO_CHECKOUT);
  if (checkoutSelector) {
    emit(
      ev('add_to_cart.confirm.checkout_button_detected', 'Checkout button detected after add-to-cart.', 'info', {
        selector: checkoutSelector,
      }),
    );
    return { success: true, signals: ['checkout_button'] };
  }

  const currentCartCount = await readCartCount(page);
  if (
    previousCartCount !== undefined &&
    previousCartCount !== null &&
    currentCartCount !== null &&
    currentCartCount > previousCartCount
  ) {
    emit(
      ev('add_to_cart.confirm.cart_count_changed', 'Cart count increased after add-to-cart.', 'info', {
        before: previousCartCount,
        after: currentCartCount,
      }),
    );
    return { success: true, signals: ['cart_count_changed'] };
  }

  const textSelector = await firstVisibleSelector(page, CART_SUCCESS_TEXT);
  if (textSelector) {
    emit(
      ev('add_to_cart.confirm.cart_text_detected', 'Cart or checkout text detected after add-to-cart.', 'info', {
        selector: textSelector,
      }),
    );
    return { success: true, signals: ['cart_text'] };
  }

  emit(ev('add_to_cart.confirm.failed', 'No add-to-cart success signal was detected.', 'error'));
  return { success: false, signals: [] };
}

export async function getCartCount(page: Page): Promise<number | null> {
  const adapter = resolveStoreAdapter(page.url());
  if (adapter) return adapter.readCartCount(page);
  return readCartCount(page);
}

/* ------------------------------------------------------------------------- */
/* Checkout entry — layered fallback                                         */
/* ------------------------------------------------------------------------- */

/** Markers on a checkout page (URL miss isn't enough — Shopify uses /checkouts/cn/). */
const CHECKOUT_DOM_MARKERS: string[] = [
  'input#email',
  'input[name="email"]',
  'input[type="email"]',
  'input[name="firstName"]',
  'input[name="checkout[shipping_address][first_name]"]',
  'input[name="address1"]',
  'input[name="checkout[shipping_address][address1]"]',
  'iframe[name*="card" i]',
  'iframe[src*="card-fields"]',
  'text=/^Contact$/i',
  'text=/^Contact information$/i',
  'text=/^Delivery$/i',
  'text=/^Shipping$/i',
  'text=/^Shipping method$/i',
  'text=/^Payment$/i',
];

async function isOnCheckout(page: Page): Promise<boolean> {
  if (isCheckoutUrl(page.url())) return true;
  for (const marker of CHECKOUT_DOM_MARKERS) {
    const visible = await page
      .locator(marker)
      .first()
      .isVisible()
      .catch(() => false);
    if (visible) return true;
  }
  return false;
}

/**
 * Wait up to `timeoutMs` for the page to look like a checkout. Races the URL
 * pattern against the DOM markers so we wake up as soon as either signal
 * fires, instead of polling on a fixed 200ms tick.
 */
async function waitForCheckout(page: Page, timeoutMs = 5_000): Promise<boolean> {
  if (await isOnCheckout(page)) return true;

  const urlSignal = page
    .waitForURL(/\/checkout(s)?(\/|$|\?)/i, { timeout: timeoutMs })
    .then(() => true)
    .catch(() => false);

  const domSignal = page
    .waitForFunction(
      (markers) => {
        const isVis = (el: Element | null) => {
          if (!el) return false;
          const rect = (el as HTMLElement).getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };
        for (const marker of markers) {
          if (marker.startsWith('text=')) {
            const re = marker.slice('text='.length);
            const match = re.match(/^\/(.+)\/([a-z]*)$/);
            if (!match) continue;
            const regex = new RegExp(match[1] as string, match[2]);
            const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
            let node = walker.nextNode();
            while (node) {
              if (regex.test(node.textContent ?? '')) {
                if (isVis(node.parentElement)) return true;
              }
              node = walker.nextNode();
            }
            continue;
          }
          const el = document.querySelector(marker);
          if (isVis(el)) return true;
        }
        return false;
      },
      CHECKOUT_DOM_MARKERS,
      { timeout: timeoutMs, polling: 250 },
    )
    .then(() => true)
    .catch(() => false);

  const winner = await Promise.race([urlSignal, domSignal]);
  if (winner) return true;
  // Whichever signal didn't fire may yet resolve before the deadline; await
  // both for a final answer.
  const [urlOk, domOk] = await Promise.all([urlSignal, domSignal]);
  return urlOk || domOk;
}

/**
 * Resilient click: scroll into view → normal click → fall back to force click.
 * Returns true if the click landed (Playwright's click resolved without throw).
 */
async function resilientCheckoutClick(
  page: Page,
  locator: Locator,
  emit: EventSink,
  clickMetrics: ClickMetricsRecorder | undefined,
  selector?: string,
): Promise<boolean> {
  const target = locator.first();
  await target.scrollIntoViewIfNeeded({ timeout: 1_500 }).catch(() => undefined);

  // Normal click first.
  try {
    await trackedLocatorClick(page, target, {
      recorder: clickMetrics,
      purpose: 'checkout_entry',
      selector,
      label: 'checkout button',
      timeout: 3_000,
    });
    return true;
  } catch (err) {
    emit(
      ev(
        'checkout.enter.click_retry',
        'Checkout button click failed — retrying with force.',
        'warn',
        { error: err instanceof Error ? err.message : String(err) },
      ),
    );
  }

  // Force click as fallback when something covers the element.
  try {
    await trackedLocatorClick(page, target, {
      recorder: clickMetrics,
      purpose: 'checkout_entry',
      selector,
      label: 'checkout button',
      force: true,
      timeout: 3_000,
    });
    return true;
  } catch (err) {
    emit(
      ev('checkout.enter.click_failed', 'Force click on checkout button failed.', 'warn', {
        error: err instanceof Error ? err.message : String(err) },
      ),
    );
    return false;
  }
}

/**
 * Search a given scope (page-wide or scoped to a drawer Locator) for the first
 * visible & enabled checkout button. Returns the locator + which selector hit.
 */
async function findCheckoutEntryIn(
  scope: Page | Locator,
): Promise<{ locator: Locator; selector: string } | null> {
  for (const selector of PROCEED_TO_CHECKOUT) {
    const candidate = scope.locator(selector).first();
    const visible = await candidate.isVisible().catch(() => false);
    if (!visible) continue;
    const enabled = await candidate.isEnabled().catch(() => true);
    if (!enabled) continue;
    return { locator: candidate, selector };
  }
  return null;
}

/**
 * Try every checkout selector in the given scope. For each visible+enabled hit,
 * click resiliently and wait briefly for the URL/DOM to look like checkout. If
 * one selector's click doesn't land us in checkout, move on to the next.
 */
async function tryClickCheckoutIn(
  page: Page,
  scope: Page | Locator,
  emit: EventSink,
  hitEvent: string,
  clickedEvent: string,
  clickMetrics?: ClickMetricsRecorder,
): Promise<boolean> {
  for (const selector of PROCEED_TO_CHECKOUT) {
    const candidate = scope.locator(selector).first();
    const visible = await candidate.isVisible().catch(() => false);
    if (!visible) continue;
    const enabled = await candidate.isEnabled().catch(() => true);
    if (!enabled) continue;

    emit(ev(hitEvent, 'Checkout entry candidate found.', 'info', { selector }));

    const clicked = await resilientCheckoutClick(page, candidate, emit, clickMetrics, selector);
    if (!clicked) continue;

    emit(ev(clickedEvent, 'Checkout entry candidate clicked.', 'info', { selector }));
    await page.waitForLoadState('domcontentloaded').catch(() => undefined);
    if (await waitForCheckout(page, 5_000)) return true;
  }
  return false;
}

/**
 * Look for a checkout button on the current page, preferring cart-drawer/dialog
 * scopes so we don't accidentally click an unrelated nav link. Returns true if
 * checkout was reached.
 */
export async function enterCheckoutFromCurrentPageOrDrawer(
  page: Page,
  emit: EventSink,
  clickMetrics?: ClickMetricsRecorder,
): Promise<boolean> {
  emit(ev('checkout.enter.drawer_search_start', 'Searching for checkout entry in cart drawer / current page.'));

  // 1. Try each drawer scope in order, finding a checkout button inside it.
  for (const scopeSelector of CART_DRAWER_SCOPES) {
    const drawer = page.locator(scopeSelector).first();
    const visible = await drawer.isVisible().catch(() => false);
    if (!visible) continue;

    const found = await findCheckoutEntryIn(drawer);
    if (!found) continue;

    emit(
      ev('checkout.enter.drawer_button_found', 'Checkout button located inside drawer scope.', 'info', {
        scope: scopeSelector,
        selector: found.selector,
      }),
    );

    const clicked = await resilientCheckoutClick(page, found.locator, emit, clickMetrics, found.selector);
    if (!clicked) continue;

    emit(
      ev('checkout.enter.drawer_button_clicked', 'Drawer checkout button clicked.', 'info', {
        scope: scopeSelector,
        selector: found.selector,
      }),
    );
    await page.waitForLoadState('domcontentloaded').catch(() => undefined);
    if (await waitForCheckout(page, 5_000)) {
      emit(ev('checkout.enter.drawer_success', 'Reached checkout from drawer.', 'info', { url: page.url() }));
      return true;
    }
  }

  // 2. Page-wide fallback (still on the storefront / product page).
  if (
    await tryClickCheckoutIn(
      page,
      page,
      emit,
      'checkout.enter.drawer_button_found',
      'checkout.enter.drawer_button_clicked',
      clickMetrics,
    )
  ) {
    emit(ev('checkout.enter.drawer_success', 'Reached checkout from current page.', 'info', { url: page.url() }));
    return true;
  }

  return false;
}

export async function enterCheckout(
  page: Page,
  storeUrl: string,
  emit: EventSink,
  checkpoint?: Checkpoint,
  clickMetrics?: ClickMetricsRecorder,
  outcome?: NikeEntryOutcome,
): Promise<boolean> {
  emit(ev('checkout.enter.start', 'Trying to enter checkout.'));

  const snapshot = async (name: string): Promise<void> => {
    if (checkpoint) await checkpoint(name).catch(() => undefined);
  };

  // --- Store-adapter path -------------------------------------------------
  // A matched adapter (e.g. Nike) owns checkout entry entirely — Nike isn't
  // a Shopify store and direct `/checkout` is an empty shell there.
  const adapter =
    resolveStoreAdapter(storeUrl) ?? resolveStoreAdapter(page.url());
  if (adapter) {
    const result = await adapter.enterCheckout(page, storeUrl, emit, clickMetrics);
    await snapshot(`06a-checkout-${adapter.name}`);
    if (outcome && result.cartEmpty) outcome.cartEmpty = true;
    if (result.reached) {
      emit(
        ev('checkout.entered', `Checkout entered via ${adapter.name} flow.`, 'info', {
          url: page.url(),
          adapter: adapter.name,
        }),
      );
      return true;
    }
    emit(
      ev('checkout.enter.failed', `${adapter.name} checkout entry failed.`, 'error', {
        url: page.url(),
        adapter: adapter.name,
        cartEmpty: result.cartEmpty ?? false,
      }),
    );
    return false;
  }

  // --- 1. Cart drawer / current page ---------------------------------------
  if (await enterCheckoutFromCurrentPageOrDrawer(page, emit, clickMetrics)) {
    await snapshot('06a-checkout-drawer-search');
    emit(ev('checkout.entered', 'Checkout entered from drawer/current page.', 'info', { url: page.url() }));
    return true;
  }
  await snapshot('06a-checkout-drawer-search');

  // --- 2. Direct /checkout navigation -------------------------------------
  // Tried before /cart: when Shopify accepts a direct hit it skips the cart
  // round-trip entirely. If the storefront bounces us back, tier 3 handles it.
  const baseUrl = storeUrl.replace(/\/$/, '');
  emit(ev('checkout.fallback.direct_checkout', 'Navigating directly to /checkout.', 'warn'));
  await page.goto(`${baseUrl}/checkout`, { waitUntil: 'domcontentloaded' }).catch(() => undefined);
  if (await waitForCheckout(page, 5_000)) {
    await snapshot('06b-direct-checkout-result');
    emit(
      ev('checkout.enter.direct_checkout_success', 'Reached checkout via direct /checkout.', 'info', {
        url: page.url(),
      }),
    );
    emit(ev('checkout.entered', 'Checkout entered through direct /checkout fallback.', 'info', { url: page.url() }));
    return true;
  }
  await snapshot('06b-direct-checkout-result');

  // --- 3. /cart page fallback ---------------------------------------------
  emit(ev('checkout.fallback.cart', 'Direct /checkout did not land — falling back to /cart.', 'warn'));
  await page.goto(`${baseUrl}/cart`, { waitUntil: 'domcontentloaded' }).catch(() => undefined);

  emit(ev('checkout.enter.cart_page_search_start', 'Searching for checkout button on /cart page.'));
  if (
    await tryClickCheckoutIn(
      page,
      page,
      emit,
      'checkout.enter.cart_page_button_found',
      'checkout.enter.cart_page_button_clicked',
      clickMetrics,
    )
  ) {
    await snapshot('06c-cart-page-checkout-search');
    emit(ev('checkout.enter.cart_page_success', 'Reached checkout from /cart page.', 'info', { url: page.url() }));
    emit(ev('checkout.entered', 'Checkout entered from /cart page.', 'info', { url: page.url() }));
    return true;
  }
  await snapshot('06c-cart-page-checkout-search');

  emit(
    ev(
      'checkout.enter.failed',
      'Could not enter checkout through drawer, /cart, or direct /checkout navigation.',
      'error',
      { url: page.url() },
    ),
  );
  return false;
}
