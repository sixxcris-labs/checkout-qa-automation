/**
 * checkout-state-detector.ts — classify the current page into one of a fixed
 * set of checkout-flow states. Site-agnostic: relies on DOM + URL signals that
 * any storefront/checkout exposes, not on theme- or store-specific selectors.
 *
 * The classifier is split into two parts so it's unit-testable:
 *   - captureCheckoutStateSnapshot(page) — does all the page probing
 *   - classifyCheckoutState(snapshot)    — pure decision function
 *
 * `detectCheckoutState(page)` is the convenience composition the runtime uses.
 */
import type { Locator, Page } from 'playwright';
import type { JobEvent } from '@checkout-qa/shared';
import { makeEvent as ev } from '../automation/safe-action.js';
import { getElementCoveringTarget } from './overlay-dismiss.js';

export type CheckoutState =
  | 'product_page'
  | 'variant_required'
  | 'cart_drawer'
  | 'cart_page'
  | 'checkout_contact'
  | 'checkout_shipping'
  | 'checkout_delivery'
  | 'checkout_payment'
  | 'checkout_review_or_payment_ready'
  | 'checkout_loading'
  | 'checkout_signin_or_member_gate'
  | 'checkout_cart_or_summary'
  | 'checkout_empty_or_blocked'
  | 'checkout_contact_or_shipping'
  | 'review_ready'
  | 'queue_or_throttle'
  | 'blocked_by_overlay'
  | 'out_of_stock'
  | 'unknown';

type EventSink = (event: JobEvent) => void;

/**
 * Boolean snapshot of all the page signals the classifier reads. Captured in a
 * single browser round-trip; the classifier itself is pure.
 */
export interface CheckoutStateSnapshot {
  url: string;
  hasBlockingOverlay: boolean;
  hasQueueOrThrottle: boolean;
  hasReviewMarker: boolean;
  hasPaymentFrame: boolean;
  isCheckoutUrl: boolean;
  hasPaymentMarkers: boolean;
  hasShippingMarkers: boolean;
  hasContactMarkers: boolean;
  /** Delivery/shipping-method section visible (Nike's "Delivery" step etc.). */
  hasDeliveryMarkers: boolean;
  /** Order-summary / review / final-CTA section visible without a payment iframe. */
  hasOrderSummaryMarkers: boolean;
  /** True when on a /checkout URL but nothing specific resolved yet (skeleton, spinner). */
  hasCheckoutLoadingIndicators: boolean;
  /** Total count of visible form-control fields anywhere on the page. */
  visibleFieldCount: number;
  /** Visible button labels — kept short, used both for classification and diagnostics. */
  visibleButtonLabels: string[];
  isCartUrl: boolean;
  hasCartDrawerMarkers: boolean;
  hasOutOfStockMarkers: boolean;
  hasVariantInvalid: boolean;
  hasProductPageMarkers: boolean;
  /** Diagnostics — captured in the same evaluate() so unknown-checkout dumps come free. */
  documentTitle: string;
  bodyTextSample: string;
  visibleInputCount: number;
  visibleLinkLabels: string[];
  iframeCount: number;
  iframeSources: string[];
  formCount: number;
  modalCount: number;
  hasLoadingIndicators: boolean;
  hasSigninOrMemberKeywords: boolean;
  hasCartOrSummaryKeywords: boolean;
  hasMeaningfulBodyText: boolean;
}

/**
 * Pure decision function. Order matters — the highest-priority match wins so
 * blockers (overlays, queues) supersede normal flow detection.
 */
export function classifyCheckoutState(s: CheckoutStateSnapshot): CheckoutState {
  if (s.hasBlockingOverlay) return 'blocked_by_overlay';
  if (s.hasQueueOrThrottle) return 'queue_or_throttle';
  if (s.hasReviewMarker) return 'review_ready';
  if (s.hasPaymentFrame || (s.isCheckoutUrl && s.hasPaymentMarkers)) return 'checkout_payment';
  // On a /checkout URL with both fields filled and a final CTA visible, we're
  // effectively at "review_or_payment_ready" — applies to sites that don't use
  // an iframe payment field (e.g. Nike).
  if (s.isCheckoutUrl && s.hasOrderSummaryMarkers && s.visibleFieldCount > 0) {
    return 'checkout_review_or_payment_ready';
  }
  if (s.isCheckoutUrl && s.hasDeliveryMarkers) return 'checkout_delivery';
  if (s.isCheckoutUrl && s.hasShippingMarkers) return 'checkout_shipping';
  if (s.isCheckoutUrl && s.hasContactMarkers) return 'checkout_contact';
  // Nike-style /checkout pages with no fillable fields: classify by what the
  // page *does* show (sign-in gate, cart summary, loading shell, or empty)
  // instead of falling through to 'unknown'.
  if (s.isCheckoutUrl && s.visibleFieldCount === 0) {
    if (s.hasSigninOrMemberKeywords) return 'checkout_signin_or_member_gate';
    if (s.hasCartOrSummaryKeywords) return 'checkout_cart_or_summary';
    if (s.hasCheckoutLoadingIndicators || s.hasLoadingIndicators) return 'checkout_loading';
    if (!s.hasMeaningfulBodyText) return 'checkout_empty_or_blocked';
  }
  // On a /checkout URL with at least one visible form control but no specific
  // phase recognized → "checkout_loading" rather than the catch-all "unknown".
  if (s.isCheckoutUrl && (s.visibleFieldCount > 0 || s.hasCheckoutLoadingIndicators)) {
    return 'checkout_loading';
  }
  if (s.isCartUrl) return 'cart_page';
  if (s.hasCartDrawerMarkers) return 'cart_drawer';
  if (s.hasOutOfStockMarkers) return 'out_of_stock';
  if (s.hasVariantInvalid) return 'variant_required';
  if (s.hasProductPageMarkers) return 'product_page';
  return 'unknown';
}

/**
 * Probe the page for every signal classifyCheckoutState needs. One evaluate()
 * round-trip plus URL inspection; safe to call between phases.
 */
export async function captureCheckoutStateSnapshot(page: Page): Promise<CheckoutStateSnapshot> {
  const url = page.url();
  const isCheckoutUrl = /\/checkout(s)?(\/|$|\?)/i.test(url);
  const isCartUrl = /\/cart(\/|$|\?)/i.test(url) && !isCheckoutUrl;

  const dom = await page
    .evaluate(() => {
      const visible = (el: Element | null): boolean => {
        if (!el) return false;
        const rect = (el as HTMLElement).getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return false;
        const style = window.getComputedStyle(el as HTMLElement);
        return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
      };
      const anyVisible = (selector: string): boolean => {
        const nodes = Array.from(document.querySelectorAll(selector));
        for (const n of nodes) if (visible(n)) return true;
        return false;
      };
      const bodyText = (document.body?.innerText ?? '').toLowerCase();
      const title = (document.title ?? '').toLowerCase();

      // Cookie / consent banners are often plain divs (not ARIA dialogs).
      // Detect the major CMP containers + generic cookie/consent IDs/classes
      // so the state machine sees them as "blocked_by_overlay" too.
      const COOKIE_BANNER_SELECTORS = [
        '#onetrust-banner-sdk',
        '#onetrust-consent-sdk',
        '#CybotCookiebotDialog',
        '.klaro .cookie-notice',
        '.klaro .cookie-modal',
        '.osano-cm-window',
        '[id*="cookie-banner" i]',
        '[id*="cookie-consent" i]',
        '[class*="cookie-banner" i]',
        '[class*="cookie-consent" i]',
        '[class*="cookie-notice" i]',
        '[id*="consent-banner" i]',
        '[class*="consent-banner" i]',
      ].join(',');

      const hasBlockingOverlay =
        anyVisible('[role="dialog"]') ||
        anyVisible('[aria-modal="true"]') ||
        anyVisible(COOKIE_BANNER_SELECTORS);

      const hasQueueOrThrottle =
        /queue|waiting room|throttle|too many requests|please wait|you are in line/.test(
          `${title} ${bodyText}`,
        );

      const hasReviewMarker =
        /\breview (your )?order\b/.test(bodyText) ||
        anyVisible('[data-step="review"]') ||
        anyVisible('button:not([disabled])') &&
          /(place order|pay now|complete order|complete purchase)/.test(bodyText);

      const hasPaymentFrame =
        document.querySelector(
          'iframe[name^="card-fields-number"], iframe[id^="card-fields-number"], iframe[name^="__privateStripeFrame"]',
        ) !== null;

      const hasPaymentMarkers =
        anyVisible('input[autocomplete="cc-number"]') ||
        anyVisible('input[autocomplete="cc-exp"]') ||
        anyVisible('input[autocomplete="cc-csc"]') ||
        /\b(card number|payment method|billing address|enter (your )?card)\b/.test(bodyText);

      const hasShippingMarkers =
        anyVisible('input[autocomplete="address-line1"]') ||
        anyVisible('input[autocomplete="address-line2"]') ||
        anyVisible('input[autocomplete="postal-code"]') ||
        anyVisible('input[autocomplete="given-name"]') ||
        anyVisible('input[autocomplete="family-name"]') ||
        anyVisible('input[name="address1"]') ||
        anyVisible('select[autocomplete="country"]');

      const hasContactMarkers =
        anyVisible('input[type="email"]') ||
        anyVisible('input[name="email"]') ||
        anyVisible('input[id="email"]') ||
        anyVisible('input[autocomplete="email"]') ||
        anyVisible('input[autocomplete="tel"]') ||
        anyVisible('input[type="tel"]');

      const hasDeliveryMarkers =
        /\b(delivery options?|delivery method|shipping method|delivery address|how should we ship|pick up|standard delivery|express delivery)\b/.test(
          bodyText,
        ) ||
        anyVisible('[data-section="delivery"]') ||
        anyVisible('[data-section="shipping_method"]');

      const hasOrderSummaryMarkers =
        /\b(order summary|order total|subtotal|review (your )?order|continue to (payment|review)|place (your )?order|complete (your )?order)\b/.test(
          bodyText,
        ) ||
        anyVisible('[data-section="review"]') ||
        anyVisible('[data-section="summary"]') ||
        anyVisible('[class*="order-summary" i]') ||
        anyVisible('[class*="OrderSummary" i]');

      const hasCheckoutLoadingIndicators =
        anyVisible('.LoadingShell') ||
        anyVisible('.SkeletonButton') ||
        anyVisible('.SkeletonText') ||
        anyVisible('[class*="skeleton" i]') ||
        anyVisible('[class*="spinner" i]') ||
        anyVisible('[aria-busy="true"]');

      const visibleFields = Array.from(
        document.querySelectorAll('input, select, textarea'),
      ).filter((el) => {
        const type = (el as HTMLInputElement).type;
        if (type === 'hidden') return false;
        return visible(el);
      });
      const visibleFieldCount = visibleFields.length;

      const visibleButtonLabels = Array.from(
        document.querySelectorAll('button, [role="button"]'),
      )
        .filter((el) => visible(el))
        .map((el) =>
          ((el as HTMLElement).innerText || el.getAttribute('aria-label') || el.textContent || '')
            .trim()
            .slice(0, 60),
        )
        .filter((label) => label.length > 0)
        .slice(0, 20);

      const hasCartDrawerMarkers =
        anyVisible('[data-cart-drawer]') ||
        anyVisible('.cart-drawer') ||
        anyVisible('#CartDrawer') ||
        anyVisible('[class*="cart-drawer"]');

      const hasOutOfStockMarkers =
        /\b(sold out|out of stock|currently unavailable)\b/.test(bodyText);

      const hasVariantInvalid =
        /(cannot find variant|no variant selected|please select a variant|choose a variant|select an option|this variant is unavailable|variant unavailable)/.test(
          bodyText,
        );

      const hasProductPageMarkers =
        anyVisible('form[action*="/cart/add"]') ||
        anyVisible('button[name="add"]') ||
        anyVisible('[data-product-form]');

      const documentTitle = (document.title ?? '').trim();
      const bodyTextRaw = (document.body?.innerText ?? '').trim();
      const bodyTextSample = bodyTextRaw.slice(0, 1500);
      const hasMeaningfulBodyText = bodyTextRaw.length > 200;

      const visibleInputCount = Array.from(
        document.querySelectorAll('input:not([type="hidden"])'),
      ).filter((el) => visible(el)).length;

      const visibleLinkLabels = Array.from(document.querySelectorAll('a'))
        .filter((el) => visible(el))
        .map((el) =>
          ((el as HTMLElement).innerText || el.getAttribute('aria-label') || el.textContent || '')
            .trim()
            .slice(0, 60),
        )
        .filter((label) => label.length > 0)
        .slice(0, 20);

      const iframes = Array.from(document.querySelectorAll('iframe'));
      const iframeCount = iframes.length;
      const iframeSources = iframes
        .map((f) => (f as HTMLIFrameElement).src || '')
        .filter((s) => s.length > 0)
        .slice(0, 10);

      const formCount = document.querySelectorAll('form').length;

      const modalCount = Array.from(
        document.querySelectorAll(
          '[role="dialog"], [aria-modal="true"], [class*="modal" i]:not([aria-hidden="true"])',
        ),
      ).filter((el) => visible(el)).length;

      const hasLoadingIndicators =
        anyVisible('.LoadingShell') ||
        anyVisible('.SkeletonButton') ||
        anyVisible('.SkeletonText') ||
        anyVisible('[class*="skeleton" i]') ||
        anyVisible('[class*="spinner" i]') ||
        anyVisible('[aria-busy="true"]') ||
        /\b(loading|please wait|loading…|just a moment)\b/.test(bodyText);

      const hasSigninOrMemberKeywords =
        /\b(sign in|signin|sign-in|log in|login|join|become a member|continue as guest)\b/.test(
          bodyText,
        ) || / member\b/.test(bodyText);

      const hasPlaceOrderButton =
        /\b(place (your )?order|complete (your )?order|complete purchase|pay now)\b/.test(bodyText);
      const hasCartOrSummaryKeywords =
        !hasPlaceOrderButton &&
        /\b(order summary|your cart|cart total|subtotal|shopping bag|your bag|your order)\b/.test(
          bodyText,
        );

      return {
        hasBlockingOverlay,
        hasQueueOrThrottle,
        hasReviewMarker,
        hasPaymentFrame,
        hasPaymentMarkers,
        hasShippingMarkers,
        hasContactMarkers,
        hasDeliveryMarkers,
        hasOrderSummaryMarkers,
        hasCheckoutLoadingIndicators,
        visibleFieldCount,
        visibleButtonLabels,
        hasCartDrawerMarkers,
        hasOutOfStockMarkers,
        hasVariantInvalid,
        hasProductPageMarkers,
        documentTitle,
        bodyTextSample,
        visibleInputCount,
        visibleLinkLabels,
        iframeCount,
        iframeSources,
        formCount,
        modalCount,
        hasLoadingIndicators,
        hasSigninOrMemberKeywords,
        hasCartOrSummaryKeywords,
        hasMeaningfulBodyText,
      };
    })
    .catch(() => ({
      hasBlockingOverlay: false,
      hasQueueOrThrottle: false,
      hasReviewMarker: false,
      hasPaymentFrame: false,
      hasPaymentMarkers: false,
      hasShippingMarkers: false,
      hasContactMarkers: false,
      hasDeliveryMarkers: false,
      hasOrderSummaryMarkers: false,
      hasCheckoutLoadingIndicators: false,
      visibleFieldCount: 0,
      visibleButtonLabels: [] as string[],
      hasCartDrawerMarkers: false,
      hasOutOfStockMarkers: false,
      hasVariantInvalid: false,
      hasProductPageMarkers: false,
      documentTitle: '',
      bodyTextSample: '',
      visibleInputCount: 0,
      visibleLinkLabels: [] as string[],
      iframeCount: 0,
      iframeSources: [] as string[],
      formCount: 0,
      modalCount: 0,
      hasLoadingIndicators: false,
      hasSigninOrMemberKeywords: false,
      hasCartOrSummaryKeywords: false,
      hasMeaningfulBodyText: false,
    }));

  return { url, isCheckoutUrl, isCartUrl, ...dom };
}

/**
 * Probe + classify in one call. When a `target` locator is supplied, also
 * check whether that target is currently covered; if so, the state is forced
 * to `blocked_by_overlay` regardless of what the page-level signals say.
 */
export async function detectCheckoutState(
  page: Page,
  target?: Locator,
): Promise<CheckoutState> {
  if (target) {
    const covering = await getElementCoveringTarget(page, target).catch(() => null);
    if (covering) return 'blocked_by_overlay';
  }
  const snapshot = await captureCheckoutStateSnapshot(page);
  return classifyCheckoutState(snapshot);
}

/**
 * Detect the current state and emit a `state.detected` event. Use at phase
 * transitions in the checkout flow. The `where` label distinguishes call sites
 * in the dashboard timeline. Pass a `target` to also detect target-coverage.
 */
export async function detectAndEmitState(
  page: Page,
  emit: EventSink,
  where: string,
  target?: Locator,
): Promise<CheckoutState> {
  const state = await detectCheckoutState(page, target);
  emit(ev('state.detected', `Detected state: ${state}`, 'info', { state, where, url: page.url() }));
  if (state === 'blocked_by_overlay') {
    emit(
      ev('state.blocked_by_overlay', 'Page is blocked by an overlay.', 'warn', {
        state,
        where,
        url: page.url(),
      }),
    );
  }
  if (state === 'unknown') {
    emit(
      ev('checkout.state.unknown', 'Detector could not classify the current page.', 'warn', {
        state,
        where,
        url: page.url(),
      }),
    );
  }
  return state;
}

/**
 * Lightweight diagnostics for the `finalStopReason` field on failure. Built
 * from the same snapshot used by classifyCheckoutState so callers don't need
 * to do a second round-trip.
 */
export interface CheckoutDiagnostics {
  url: string;
  lastDetectedState: CheckoutState;
  visibleFieldCount: number;
  visibleButtonLabels: string[];
  hasBlockingOverlay: boolean;
  hasContactMarkers: boolean;
  hasShippingMarkers: boolean;
  hasDeliveryMarkers: boolean;
  hasPaymentMarkers: boolean;
  hasOrderSummaryMarkers: boolean;
  documentTitle: string;
  bodyTextSample: string;
  visibleInputCount: number;
  visibleLinkLabels: string[];
  iframeCount: number;
  iframeSources: string[];
  formCount: number;
  modalCount: number;
  hasLoadingIndicators: boolean;
  hasSigninOrMemberKeywords: boolean;
  hasCartOrSummaryKeywords: boolean;
}

export async function captureCheckoutDiagnostics(page: Page): Promise<CheckoutDiagnostics> {
  const snapshot = await captureCheckoutStateSnapshot(page);
  return {
    url: snapshot.url,
    lastDetectedState: classifyCheckoutState(snapshot),
    visibleFieldCount: snapshot.visibleFieldCount,
    visibleButtonLabels: snapshot.visibleButtonLabels,
    hasBlockingOverlay: snapshot.hasBlockingOverlay,
    hasContactMarkers: snapshot.hasContactMarkers,
    hasShippingMarkers: snapshot.hasShippingMarkers,
    hasDeliveryMarkers: snapshot.hasDeliveryMarkers,
    hasPaymentMarkers: snapshot.hasPaymentMarkers,
    hasOrderSummaryMarkers: snapshot.hasOrderSummaryMarkers,
    documentTitle: snapshot.documentTitle,
    bodyTextSample: snapshot.bodyTextSample,
    visibleInputCount: snapshot.visibleInputCount,
    visibleLinkLabels: snapshot.visibleLinkLabels,
    iframeCount: snapshot.iframeCount,
    iframeSources: snapshot.iframeSources,
    formCount: snapshot.formCount,
    modalCount: snapshot.modalCount,
    hasLoadingIndicators: snapshot.hasLoadingIndicators,
    hasSigninOrMemberKeywords: snapshot.hasSigninOrMemberKeywords,
    hasCartOrSummaryKeywords: snapshot.hasCartOrSummaryKeywords,
  };
}
