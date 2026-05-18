/**
 * shop-pay-block.ts — prevent the Shop "Confirm it's you" modal at the
 * network layer so it can never block the guest-checkout form.
 *
 * The modal is rendered by a script bundle loaded from `shop.app` /
 * `shopifycloud/shop-js`. When the email matches a Shop account, that script
 * pops a verification modal that:
 *   - cannot be closed with Escape,
 *   - has a close affordance whose selector varies by Shop deployment,
 *   - sometimes re-mounts itself after dismissal.
 *
 * Chasing it after the fact is fragile. Blocking the script removes the
 * trigger entirely. This is appropriate for a QA tool exercising guest
 * checkout — a real shopper who isn't a Shop user sees the same flow.
 *
 * SCOPE: blocks the Shop Pay accelerator UI ONLY. Does NOT block payment
 * processing (Shopify Payments / Stripe), card-fields iframes, or any other
 * Shopify infrastructure. See docs/GUARDRAILS.md.
 */
import type { Page } from 'playwright';
import type { JobEvent } from '@checkout-qa/shared';
import { makeEvent as ev } from '../automation/safe-action.js';

type EventSink = (event: JobEvent) => void;

/**
 * URL substrings that identify Shop Pay accelerator assets. Anything matching
 * is aborted at the Playwright route layer. Be specific — over-matching will
 * break legitimate Shopify payment infrastructure.
 */
const SHOP_PAY_URL_PATTERNS: readonly string[] = [
  'shop.app/pay/',
  'shop.app/checkouts/',
  '/shop-pay-',
  '/shopifycloud/shop-js/',
  '/shopifycloud/shop/',
  'shop-login-button',
  'shop-pay-modal',
];

/**
 * Install a route handler on the page that aborts Shop Pay accelerator
 * requests. Idempotent within a page — safe to call multiple times; only the
 * first call attaches a handler.
 */
export async function installShopPayBlock(page: Page, emit: EventSink): Promise<void> {
  const flag = '__shopPayBlocked';
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if ((page as any)[flag]) return;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (page as any)[flag] = true;

  await page.route('**/*', async (route) => {
    const url = route.request().url();
    for (const pat of SHOP_PAY_URL_PATTERNS) {
      if (url.includes(pat)) {
        await route.abort('blockedbyclient').catch(() => undefined);
        return;
      }
    }
    await route.continue().catch(() => undefined);
  });

  emit(
    ev('shop_pay.blocked', 'Installed Shop Pay accelerator block at the network layer.', 'info', {
      patterns: SHOP_PAY_URL_PATTERNS,
    }),
  );
}

/**
 * Best-effort: hide / remove any Shop Pay UI that has already mounted before
 * the block was installed. Reaches into open shadow roots used by the
 * `shop-login-button` / `shop-pay-modal` web components.
 */
export async function hideShopPayUI(page: Page, emit: EventSink): Promise<void> {
  const removed = await page
    .evaluate(() => {
      const TAGS = ['shop-login-button', 'shop-pay-modal', 'shop-user-status'];
      let count = 0;

      const walk = (root: Document | ShadowRoot) => {
        for (const tag of TAGS) {
          root.querySelectorAll(tag).forEach((el) => {
            (el as HTMLElement).style.display = 'none';
            el.remove();
            count += 1;
          });
        }
        // Recurse into any open shadow roots so we catch nested components.
        root.querySelectorAll('*').forEach((el) => {
          const sr = (el as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot;
          if (sr) walk(sr);
        });
      };
      walk(document);

      // Also kill any role=dialog whose accessible name mentions "Shop".
      document.querySelectorAll('[role="dialog"]').forEach((dlg) => {
        const label = (dlg.getAttribute('aria-label') ?? '') + ' ' + (dlg.textContent ?? '');
        if (/\bShop( Pay|Account|verification|Confirm)/i.test(label)) {
          (dlg as HTMLElement).style.display = 'none';
          dlg.remove();
          count += 1;
        }
      });

      return count;
    })
    .catch(() => 0);

  if (removed > 0) {
    emit(
      ev('shop_pay.ui_removed', `Removed ${removed} Shop Pay element(s) from the DOM.`, 'info', {
        removed,
      }),
    );
  }
}
