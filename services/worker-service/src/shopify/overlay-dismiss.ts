/**
 * overlay-dismiss.ts — close intrusive overlays that block the user flow.
 *
 * Handles: cookie/consent banners, newsletter modals, region selectors,
 * Shop Pay "Confirm it's you" verification modals, generic role=dialog
 * overlays. Three families of selectors:
 *
 *   1. Provider-specific IDs (CMP vendors, Shop Pay) — unambiguous.
 *   2. Generic close-X / dismiss patterns scoped to a visible dialog.
 *   3. Text-based dismissals scoped to `[role="dialog"]` / `[aria-modal=true]`
 *      ancestors only — keeps words like "Continue" from colliding with the
 *      Shopify checkout-step continue button (which isn't dialog-scoped).
 *
 * Every click is guarded by the DANGEROUS_BUTTON_PATTERNS deny-list — even if
 * a selector accidentally matches a payment CTA, we refuse to click it and
 * emit overlay.dismiss.skipped_dangerous.
 *
 * In addition to its own job, this module exposes getElementCoveringTarget
 * so safe-action can describe whatever is sitting on top of a target when
 * the `covered` gate fails.
 */
import type { Locator, Page } from 'playwright';
import type { JobEvent } from '@checkout-qa/shared';
import { makeEvent as ev } from '../automation/safe-action.js';
import type { JobProfiler } from '../automation/action-profiler.js';
import {
  trackedLocatorClick,
  type ClickMetricsRecorder,
} from '../analytics/click-metrics.js';

type EventSink = (event: JobEvent) => void;

/**
 * Provider-specific + generic close-button selectors. The full list is tried
 * in order; first visible match (that passes the danger-deny-list) is clicked.
 */
const CLOSE_BUTTON_SELECTORS: readonly string[] = [
  // --- Consent / cookie banners (CMP-specific IDs) ------------------------
  '#onetrust-accept-btn-handler',
  '#accept-recommended-btn-handler',
  '.onetrust-close-btn-handler',
  '#CybotCookiebotDialogBodyButtonAccept',
  '#CybotCookiebotDialogBodyLevelButtonAccept',
  '#CybotCookiebotDialogBodyButtonDecline',
  '.klaro .cm-btn-accept',
  '.klaro .cm-btn-accept-all',
  '.osano-cm-accept-all',
  '.osano-cm-dialog__close',
  'button[data-cookie-consent="accept"]',
  'button[data-consent-accept]',
  'button[aria-label*="accept all cookies" i]',
  'button[aria-label*="accept cookies" i]',

  // --- Shop Pay express-checkout / "Confirm it's you" verification modal -
  '[data-testid="ShopAuth-Close-Button"]',
  'shop-pay-modal button[aria-label*="lose" i]',
  'shop-login-button button[aria-label*="lose" i]',

  // --- Generic dialog close buttons (aria-label) --------------------------
  '[role="dialog"] button[aria-label*="lose" i]',
  '[role="dialog"] button[aria-label*="ismiss" i]',
  '[role="dialog"] [aria-label*="lose" i][role="button"]',
  '[aria-modal="true"] button[aria-label*="lose" i]',
  '[aria-modal="true"] button[aria-label*="ismiss" i]',

  // --- Newsletter / promo modals -----------------------------------------
  '[class*="newsletter" i] button[aria-label*="close" i]',
  '[class*="newsletter" i] button[aria-label*="dismiss" i]',
  '[class*="promo" i][role="dialog"] button[aria-label*="close" i]',

  // --- Icon-only close buttons inside a visible dialog -------------------
  '[role="dialog"] button.close',
  '[role="dialog"] button.modal__close',

  // --- data-testid hooks (modern frontends) -------------------------------
  'button[data-testid*="close" i]',
  'button[data-testid*="dismiss" i]',
  '[role="dialog"] [data-testid*="close" i]',
  '[role="dialog"] [data-testid*="dismiss" i]',

  // --- title attribute ----------------------------------------------------
  '[role="dialog"] button[title="Close" i]',
  '[role="dialog"] [title="Close" i][role="button"]',
  '[aria-modal="true"] button[title="Close" i]',

  // --- Last-resort: any visible × button on the page ----------------------
  'button[aria-label="Close"]',
  'button[aria-label="Close dialog"]',
  'button[aria-label="Dismiss"]',
  'button[title="Close"]',
];

/**
 * Text patterns that resolve to "safe dismissal" buttons. ONLY applied when
 * scoped to a dialog/aria-modal/cookie-banner ancestor — never against the
 * page document — so the Shopify checkout-step "Continue" button is never
 * touched. The danger deny-list still runs first on every match.
 */
const SAFE_DISMISS_TEXT_PATTERNS: readonly string[] = [
  'Accept Essentials Only',
  'Accept All',
  'Got it',
  'Continue',
  'No thanks',
  'Not now',
  'Close',
];

/** Selectors that scope a text-based dismiss search to a dialog-shaped ancestor. */
const DIALOG_ANCESTORS: readonly string[] = [
  '[role="dialog"]',
  '[aria-modal="true"]',
  '[id*="cookie-banner" i]',
  '[id*="cookie-consent" i]',
  '[class*="cookie-banner" i]',
  '[class*="cookie-consent" i]',
  '[class*="cookie-notice" i]',
  '[id*="consent-banner" i]',
  '[class*="consent-banner" i]',
  '#onetrust-banner-sdk',
  '#CybotCookiebotDialog',
  '.osano-cm-window',
  '.klaro .cookie-notice',
  '[class*="newsletter" i]',
];

/**
 * Iframe selectors for overlays the page embeds (Shop Pay auth, payment
 * modals). For each, we dive in and try the close-button list inside the
 * frame's document.
 */
const OVERLAY_IFRAMES: readonly string[] = [
  'iframe[src*="shop.app"]',
  'iframe[name*="shop" i]',
  'iframe[title*="Shop" i]',
];

/**
 * Button text/labels we MUST NEVER click while dismissing an overlay. Belt-
 * and-braces guard over the no-autonomous-order-placement rule. Even if a
 * selector accidentally matches, this refuses the click.
 */
const DANGEROUS_BUTTON_PATTERNS: readonly string[] = [
  'pay now',
  'place order',
  'submit order',
  'submit payment',
  'complete purchase',
  'complete order',
  'confirm payment',
  'buy now',
  'apple pay',
  'shop pay',
  'google pay',
  'paypal',
];

function matchesDangerousPattern(text: string): string | null {
  const normalized = text.toLowerCase().replace(/\s+/g, ' ').trim();
  if (normalized.length === 0) return null;
  for (const pattern of DANGEROUS_BUTTON_PATTERNS) {
    if (normalized.includes(pattern)) return pattern;
  }
  return null;
}

export interface DismissResult {
  dismissed: number;
  attempts: string[];
}

/** Try to click a single candidate locator with the danger-deny + force fallback. */
async function tryDismissClick(
  locator: Locator,
  page: Page,
  emit: EventSink,
  profiler: JobProfiler | undefined,
  clickMetrics: ClickMetricsRecorder | undefined,
  attemptId: string,
  scope: 'page' | 'frame' | 'dialog-text',
): Promise<boolean> {
  const accessibleText = await locator
    .evaluate((el) =>
      [
        (el as HTMLElement).innerText ?? el.textContent ?? '',
        el.getAttribute('aria-label') ?? '',
        el.getAttribute('title') ?? '',
      ].join(' '),
    )
    .catch(() => '');

  const danger = matchesDangerousPattern(accessibleText);
  if (danger) {
    clickMetrics?.recordClick({
      purpose: 'overlay_dismiss',
      selector: attemptId,
      label: accessibleText.trim().slice(0, 80) || 'overlay dismiss',
      url: page.url(),
      result: 'skipped',
      error: `Dangerous overlay dismiss candidate matched: ${danger}`,
    });
    emit(
      ev('overlay.dismiss.skipped_dangerous', 'Refused to click a payment-CTA element.', 'warn', {
        selector: attemptId,
        pattern: danger,
        text: accessibleText.trim().slice(0, 80),
      }),
    );
    return false;
  }

  profiler?.count('overlayDismissAttempts');
  emit(
    ev('overlay.dismiss.attempted', 'Closing a blocking overlay.', 'info', {
      selector: attemptId,
      scope,
    }),
  );

  const label = accessibleText.trim().slice(0, 80) || 'overlay dismiss';
  const clicked = await trackedLocatorClick(page, locator, {
    recorder: clickMetrics,
    purpose: 'overlay_dismiss',
    selector: attemptId,
    label,
    timeout: 1_000,
  })
    .then(() => true)
    .catch(() => false);
  if (!clicked) {
    const forced = await trackedLocatorClick(page, locator, {
      recorder: clickMetrics,
      purpose: 'overlay_dismiss',
      selector: attemptId,
      label,
      force: true,
      timeout: 1_000,
    })
      .then(() => true)
      .catch(() => false);
    if (!forced) {
      emit(
        ev('overlay.dismiss.failed', 'Could not click overlay close.', 'warn', {
          selector: attemptId,
          scope,
        }),
      );
      return false;
    }
  }

  profiler?.count('overlayDismissSuccesses');
  emit(
    ev('overlay.dismissed', 'Dismissed a blocking overlay.', 'info', {
      selector: attemptId,
      scope,
    }),
  );
  await page.waitForTimeout(150);
  return true;
}

/**
 * Try to dismiss every visible overlay on the page. Returns how many close
 * buttons were clicked + which ones. No-op when nothing is blocking. Tight
 * per-call budget so we don't add latency on stores with no overlays at all.
 *
 * If `profiler` is supplied, increments overlayDismissAttempts/Successes for
 * each click.
 */
export async function dismissCheckoutOverlays(
  page: Page,
  emit: EventSink,
  profiler?: JobProfiler,
  clickMetrics?: ClickMetricsRecorder,
): Promise<DismissResult> {
  const result: DismissResult = { dismissed: 0, attempts: [] };

  // --- 1. Page-level close buttons (selector-based) -----------------------
  for (const selector of CLOSE_BUTTON_SELECTORS) {
    const locator = page.locator(selector).first();
    const visible = await locator.isVisible().catch(() => false);
    if (!visible) continue;
    result.attempts.push(selector);
    const ok = await tryDismissClick(locator, page, emit, profiler, clickMetrics, selector, 'page');
    if (ok) result.dismissed += 1;
  }

  // --- 2. Text-based dismissals (dialog-scoped only) ----------------------
  // Only run inside dialog / aria-modal / cookie-banner ancestors so words
  // like "Continue" never collide with the checkout-step continue button.
  for (const ancestor of DIALOG_ANCESTORS) {
    const dialog = page.locator(ancestor).first();
    const visible = await dialog.isVisible().catch(() => false);
    if (!visible) continue;

    for (const text of SAFE_DISMISS_TEXT_PATTERNS) {
      const locator = dialog.locator(`button:has-text("${text}"), [role="button"]:has-text("${text}")`).first();
      const vis = await locator.isVisible().catch(() => false);
      if (!vis) continue;
      const attemptId = `${ancestor} >> "${text}"`;
      result.attempts.push(attemptId);
      const ok = await tryDismissClick(locator, page, emit, profiler, clickMetrics, attemptId, 'dialog-text');
      if (ok) result.dismissed += 1;
    }
  }

  // --- 3. Iframe-scoped close buttons -------------------------------------
  for (const frameSelector of OVERLAY_IFRAMES) {
    const frameVisible = await page
      .locator(frameSelector)
      .first()
      .isVisible()
      .catch(() => false);
    if (!frameVisible) continue;

    const frame = page.frameLocator(frameSelector);
    for (const buttonSelector of CLOSE_BUTTON_SELECTORS) {
      const locator = frame.locator(buttonSelector).first();
      const attached = await locator
        .waitFor({ state: 'visible', timeout: 250 })
        .then(() => true)
        .catch(() => false);
      if (!attached) continue;
      const attemptId = `${frameSelector} >> ${buttonSelector}`;
      result.attempts.push(attemptId);
      const ok = await tryDismissClick(locator, page, emit, profiler, clickMetrics, attemptId, 'frame');
      if (ok) result.dismissed += 1;
    }
  }

  if (result.dismissed > 0) {
    // Legacy summary event — kept for dashboards that already key on it.
    emit(
      ev('overlay.dismiss.done', `Dismissed ${result.dismissed} overlay(s).`, 'info', {
        attempts: result.attempts,
      }),
    );
  }
  return result;
}

/**
 * Generic-checkout-architecture alias. Same implementation as
 * dismissCheckoutOverlays — covers cookie/consent banners, newsletter modals,
 * Shop Pay verification modals, and generic role=dialog overlays. Safe to call
 * at any phase: it's a no-op when nothing is blocking.
 */
export const clearBlockingElements = dismissCheckoutOverlays;

/** Information about an element sitting on top of a target. */
export interface CoveringElementInfo {
  tagName: string;
  id: string | null;
  className: string | null;
  textContent: string | null;
  ariaLabel: string | null;
  role: string | null;
  box: { x: number; y: number; width: number; height: number } | null;
}

/**
 * Inspect what element is at the centre of the target's bounding box. Returns
 * null when the target IS the topmost element (i.e. not covered). Otherwise
 * returns descriptive info about the covering node so we can log + classify it.
 */
export async function getElementCoveringTarget(
  page: Page,
  locator: Locator,
): Promise<CoveringElementInfo | null> {
  const target = locator.first();
  const box = await target.boundingBox().catch(() => null);
  if (!box || box.width === 0 || box.height === 0) {
    return {
      tagName: 'UNKNOWN',
      id: null,
      className: null,
      textContent: null,
      ariaLabel: null,
      role: null,
      box,
    };
  }
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;

  const targetHandle = await target.elementHandle().catch(() => null);
  if (!targetHandle) return null;

  try {
    const result = await page.evaluate(
      ({ el, px, py }) => {
        const top = document.elementFromPoint(px, py);
        if (!top) return { uncovered: true } as const;
        // Target is "uncovered" if the top element IS the target or shares
        // ancestry with it (target contains top, or top contains target).
        if (top === el || (el as Element).contains(top) || top.contains(el as Element)) {
          return { uncovered: true } as const;
        }
        const rect = (top as HTMLElement).getBoundingClientRect();
        return {
          uncovered: false,
          tagName: top.tagName,
          id: top.id || null,
          className:
            typeof (top as HTMLElement).className === 'string'
              ? ((top as HTMLElement).className as string) || null
              : null,
          textContent: (top.textContent ?? '').slice(0, 200) || null,
          ariaLabel: top.getAttribute('aria-label'),
          role: top.getAttribute('role'),
          box: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        } as const;
      },
      { el: targetHandle, px: cx, py: cy },
    );
    if (result.uncovered) return null;
    return {
      tagName: result.tagName,
      id: result.id,
      className: result.className,
      textContent: result.textContent,
      ariaLabel: result.ariaLabel,
      role: result.role,
      box: result.box,
    };
  } finally {
    await targetHandle.dispose();
  }
}
