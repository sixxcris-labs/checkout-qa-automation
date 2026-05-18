/**
 * password-gate.ts — handle the Shopify "store is password protected" landing.
 *
 * Some dev/staging Shopify stores sit behind a password gate at `/password`.
 * Until the visitor enters the storefront password, every request is redirected
 * here, so the rest of the checkout flow cannot start.
 *
 * This module detects the gate and submits the configured password (default
 * "test") via the safe-action primitive. On success, navigation resolves to the
 * real storefront and the caller can continue as normal. If the gate is not
 * present, this is a no-op.
 */
import type { Page } from 'playwright';
import type { JobEvent } from '@checkout-qa/shared';
import { findFirstVisible, safeClick, makeEvent as ev } from '../automation/safe-action.js';
import { resilientFill } from '../automation/resilient-fill.js';
import type { ClickMetricsRecorder } from '../analytics/click-metrics.js';

type EventSink = (event: JobEvent) => void;

/** Default password used for password-protected dev stores. */
export const DEFAULT_STORE_PASSWORD = 'test';

/** Ranked selectors for the password input on the gate page. */
const PASSWORD_INPUT: string[] = [
  'form[action*="/password"] input[type="password"]',
  'input#password',
  'input#Password',
  'input[name="password"]',
  'input[type="password"]',
];

/** Ranked selectors for the submit button on the gate page. */
const PASSWORD_SUBMIT: string[] = [
  'form[action*="/password"] button[type="submit"]',
  'form[action*="/password"] input[type="submit"]',
  'button[type="submit"]:has-text("Enter")',
  'button:has-text("Enter")',
  'input[type="submit"][value="Enter"]',
];

/**
 * Detect whether the page is currently sitting on the Shopify storefront
 * password gate. Uses both URL + DOM signals because some themes render a
 * custom password page at a non-/password URL.
 */
async function isOnPasswordGate(page: Page): Promise<boolean> {
  if (page.url().includes('/password')) return true;
  const hasPasswordInput = await page
    .locator('input[type="password"]')
    .first()
    .isVisible()
    .catch(() => false);
  if (!hasPasswordInput) return false;
  // Filter out customer-login pages, which also have a password field.
  const looksLikeGate = await page
    .locator('text=/password protected|Enter store password|Enter using password/i')
    .first()
    .isVisible()
    .catch(() => false);
  return looksLikeGate;
}

/**
 * If the current page is the Shopify password gate, submit the password and
 * wait for the storefront to load. Safe to call when no gate is present.
 *
 * Returns true when a gate was handled, false when there was nothing to do.
 */
export async function handlePasswordGate(
  page: Page,
  emit: EventSink,
  password: string = DEFAULT_STORE_PASSWORD,
  clickMetrics?: ClickMetricsRecorder,
): Promise<boolean> {
  if (!(await isOnPasswordGate(page))) {
    return false;
  }

  emit(ev('password_gate.detected', 'Shopify password gate detected — submitting password.', 'info', {
    url: page.url(),
  }));

  const input = await findFirstVisible(page, PASSWORD_INPUT, emit, 'store password field', 2_000);
  if (!input) {
    emit(ev('password_gate.no_input', 'Password gate detected but input field not found.', 'warn'));
    return false;
  }

  await resilientFill(page, input, emit, {
    label: 'store password field',
    value: password,
  });

  const submit = await findFirstVisible(page, PASSWORD_SUBMIT, emit, 'store password submit', 2_000);
  if (!submit) {
    emit(ev('password_gate.no_submit', 'Password gate submit button not found — pressing Enter key.', 'warn'));
    await input
      .press('Enter')
      .then(() => {
        clickMetrics?.recordClick({
          purpose: 'keyboard_activate',
          label: 'Enter',
          url: page.url(),
          result: 'success',
        });
      })
      .catch((err) => {
        clickMetrics?.recordClick({
          purpose: 'keyboard_activate',
          label: 'Enter',
          url: page.url(),
          result: 'failed',
          error: err instanceof Error ? err.message : String(err),
        });
      });
  } else {
    await safeClick(page, submit, emit, {
      label: 'store password submit',
      purpose: 'password_submit',
      clickMetrics,
      confirm: async (p) => {
        await p.waitForLoadState('domcontentloaded').catch(() => undefined);
        return !p.url().includes('/password');
      },
      confirmLabel: 'left password gate',
    });
  }

  // Final settle: wait briefly for the storefront to render before continuing.
  await page.waitForLoadState('domcontentloaded').catch(() => undefined);

  if (await isOnPasswordGate(page)) {
    emit(ev('password_gate.still_gated', 'Submitted password but still on the gate page.', 'error'));
    return false;
  }

  emit(ev('password_gate.cleared', 'Password gate cleared — on the storefront.', 'info', {
    url: page.url(),
  }));
  return true;
}
