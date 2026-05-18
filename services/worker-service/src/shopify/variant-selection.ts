import type { Locator, Page } from 'playwright';
import type { CheckoutJobInput, JobEvent } from '@checkout-qa/shared';
import { makeEvent as ev } from '../automation/safe-action.js';
import type { JobProfiler } from '../automation/action-profiler.js';
import {
  trackedCheck,
  trackedLocatorClick,
  type ClickMetricsRecorder,
} from '../analytics/click-metrics.js';
import { ADD_TO_CART } from './selectors.js';
import { getElementCoveringTarget } from './overlay-dismiss.js';
import { resolveStoreAdapter } from '../automation/store-adapters/index.js';

type EventSink = (event: JobEvent) => void;

const PRODUCT_SCOPES = [
  'form[action*="/cart/add"]',
  '.product-form',
  '[class*="product-form"]',
  '[data-product-form]',
  'main',
];

const SIZE_RADIO_SELECTOR =
  '#size-selector input[type="radio"]:not([aria-disabled="true"]), [data-testid="size-selector"] input[type="radio"]:not([aria-disabled="true"])';

export interface RadioVariantCandidate {
  index: number;
  value: string;
  label: string;
}

const ALIASES: Record<string, string[]> = {
  xs: ['xs', 'extra small', 'x-small'],
  small: ['s', 'small'],
  medium: ['m', 'medium'],
  large: ['l', 'large'],
  xl: ['xl', 'x-large', 'extra large'],
  xxl: ['xxl', '2xl', '2x', 'xx-large'],
  xxxl: ['xxxl', '3xl', '3x', 'xxx-large'],
  black: ['black', 'blk'],
  white: ['white', 'wht'],
  gray: ['gray', 'grey'],
  grey: ['gray', 'grey'],
  brown: ['brown'],
  red: ['red'],
  blue: ['blue'],
  green: ['green'],
  tan: ['tan'],
  beige: ['beige'],
  yellow: ['yellow'],
  orange: ['orange'],
  pink: ['pink'],
  purple: ['purple'],

  // Shoe sizes — US sizing. normalize() turns "." into " ", so "8.5" → "8 5".
  // Stores display these in many forms: "8", "8.0", "US 8", "Size 8", etc.
  '4': ['4', '4 0', 'us 4', 'size 4'],
  '4.5': ['4 5', 'us 4 5', 'size 4 5'],
  '5': ['5', '5 0', 'us 5', 'size 5'],
  '5.5': ['5 5', 'us 5 5', 'size 5 5'],
  '6': ['6', '6 0', 'us 6', 'size 6'],
  '6.5': ['6 5', 'us 6 5', 'size 6 5'],
  '7': ['7', '7 0', 'us 7', 'size 7'],
  '7.5': ['7 5', 'us 7 5', 'size 7 5'],
  '8': ['8', '8 0', 'us 8', 'size 8'],
  '8.5': ['8 5', 'us 8 5', 'size 8 5'],
  '9': ['9', '9 0', 'us 9', 'size 9'],
  '9.5': ['9 5', 'us 9 5', 'size 9 5'],
  '10': ['10', '10 0', 'us 10', 'size 10'],
  '10.5': ['10 5', 'us 10 5', 'size 10 5'],
  '11': ['11', '11 0', 'us 11', 'size 11'],
  '11.5': ['11 5', 'us 11 5', 'size 11 5'],
  '12': ['12', '12 0', 'us 12', 'size 12'],
  '12.5': ['12 5', 'us 12 5', 'size 12 5'],
  '13': ['13', '13 0', 'us 13', 'size 13'],
  '14': ['14', '14 0', 'us 14', 'size 14'],
  '15': ['15', '15 0', 'us 15', 'size 15'],
};

function normalize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Buttons / links that *look* like variant options to a naive selector pass but
 * actually open a size-guide / fit-guide overlay. Clicking them is a dead-end
 * (and on some themes triggers a modal that blocks the rest of the flow).
 */
// Patterns are matched against normalized labels (alphanumeric tokens joined by
// single spaces), so an ampersand becomes a separator. "Size & Fit" normalizes
// to "size fit"; we match that form directly.
const GUIDE_BUTTON_PATTERNS: readonly string[] = [
  'size guide',
  'size chart',
  'size fit',
  'size and fit',
  'fit guide',
  'fit chart',
  'measurements',
  'sizing chart',
  'sizing guide',
];

/** True if a candidate option's accessible label looks like a guide/chart button, not a variant value. */
export function looksLikeGuideButton(label: string): boolean {
  const n = normalize(label);
  if (n.length === 0) return false;
  return GUIDE_BUTTON_PATTERNS.some((pattern) => n.includes(pattern));
}

function wantedValues(value: string): string[] {
  const normalized = normalize(value);
  return [...new Set([normalized, ...(ALIASES[normalized] ?? [])])];
}

function cssAttributeValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function buildRadioVariantMatch(
  candidates: RadioVariantCandidate[],
  requestedSize: string | undefined,
): RadioVariantCandidate | null {
  if (!requestedSize) return candidates[0] ?? null;

  const wanted = wantedValues(requestedSize);
  return (
    candidates.find((candidate) => {
      const values = [candidate.value, candidate.label].map(normalize);
      return wanted.some((expected) =>
        values.some((actual) => actual === expected || actual.includes(expected)),
      );
    }) ?? null
  );
}

async function productScope(page: Page): Promise<Locator> {
  for (const selector of PRODUCT_SCOPES) {
    const locator = page.locator(selector).first();
    if (await locator.isVisible().catch(() => false)) return locator;
  }
  return page.locator('body');
}

async function unavailable(locator: Locator): Promise<boolean> {
  return locator
    .evaluate((el) => {
      const element = el as HTMLElement & { disabled?: boolean };
      const text = element.innerText?.toLowerCase() ?? element.textContent?.toLowerCase() ?? '';
      const klass = typeof element.className === 'string' ? element.className.toLowerCase() : '';
      return (
        element.disabled === true ||
        element.getAttribute('aria-disabled') === 'true' ||
        element.getAttribute('data-disabled') === 'true' ||
        klass.includes('disabled') ||
        klass.includes('unavailable') ||
        klass.includes('sold-out') ||
        text.includes('sold out') ||
        text.includes('unavailable')
      );
    })
    .catch(() => true);
}

/**
 * Detect Shopify's inline "no valid variant selected" error states. The
 * button can render as visually enabled (yellow / clickable) even though
 * clicking it will fail because no concrete variant is bound — Shopify shows
 * the failure as text near the price ("Cannot find variant",
 * "Unavailable", etc.) rather than disabling the control.
 */
async function variantInvalidOnPage(page: Page): Promise<boolean> {
  return page
    .evaluate(() => {
      const text = (document.body.innerText ?? '').toLowerCase();
      const phrases = [
        'cannot find variant',
        'no variant selected',
        'please select a variant',
        'choose a variant',
        'select an option',
        'this variant is unavailable',
        'variant unavailable',
      ];
      return phrases.some((p) => text.includes(p));
    })
    .catch(() => false);
}

async function addToCartEnabled(page: Page): Promise<boolean> {
  // Inline "Cannot find variant" errors trump a visually-enabled button —
  // Shopify won't accept the form submission in that state.
  if (await variantInvalidOnPage(page)) return false;
  for (const selector of ADD_TO_CART) {
    const locator = page.locator(selector).first();
    const visible = await locator.isVisible().catch(() => false);
    if (!visible) continue;
    if (await unavailable(locator)) return false;
    return locator.isEnabled().catch(() => false);
  }
  return false;
}

export async function radioVariantState(page: Page): Promise<{
  availableCount: number;
  checkedCount: number;
}> {
  return page
    .locator(SIZE_RADIO_SELECTOR)
    .evaluateAll((inputs) => {
      const available = inputs.filter((input) => {
        const radio = input as HTMLInputElement;
        return (
          !radio.disabled &&
          radio.getAttribute('aria-disabled') !== 'true' &&
          radio.getAttribute('data-disabled') !== 'true'
        );
      });
      return {
        availableCount: available.length,
        checkedCount: available.filter((input) => (input as HTMLInputElement).checked).length,
      };
    })
    .catch(() => ({ availableCount: 0, checkedCount: 0 }));
}

async function hasAvailableRadioVariants(page: Page): Promise<boolean> {
  const state = await radioVariantState(page);
  return state.availableCount > 0;
}

async function checkedRadioVariant(page: Page): Promise<boolean> {
  const state = await radioVariantState(page);
  return state.availableCount > 0 && state.checkedCount > 0;
}

/**
 * Poll `addToCartEnabled` until it returns true or `timeoutMs` elapses. Use
 * after clicking a variant option — Shopify may take >250 ms to re-bind the
 * variant id and clear the inline "Cannot find variant" error. Returns true
 * on success, false on timeout. Emits start/ok/timeout events for tracing.
 *
 * Default timeout raised to 20s to accommodate slow stores (Kith, Nike) where
 * variant hydration + ATC re-binding can take >5s on first request.
 */
export async function waitForAddToCartEnabled(
  page: Page,
  emit: EventSink,
  timeoutMs = 20_000,
  pollMs = 200,
): Promise<boolean> {
  emit(ev('variant.atc_enabled.wait_start', 'Waiting for Add to Cart to become enabled.', 'info', { timeoutMs }));
  const start = Date.now();
  // Fast path: if already enabled, skip polling.
  if (await addToCartEnabled(page)) {
    emit(ev('variant.atc_enabled.ok', 'Add to Cart is enabled.', 'info', { durationMs: 0 }));
    return true;
  }
  while (Date.now() - start < timeoutMs) {
    await page.waitForTimeout(pollMs).catch(() => undefined);
    if (await addToCartEnabled(page)) {
      emit(
        ev('variant.atc_enabled.ok', 'Add to Cart became enabled.', 'info', {
          durationMs: Date.now() - start,
        }),
      );
      return true;
    }
  }
  emit(
    ev('variant.atc_enabled.timeout', 'Add to Cart did not become enabled before timeout.', 'warn', {
      durationMs: Date.now() - start,
    }),
  );
  return false;
}

/**
 * Wait for the product page's variant grid to render. On Nike-style stores
 * the option grid hydrates after first paint, so calling autoAvailable
 * immediately on DOMContentLoaded finds nothing. Resolves true when any of
 * the common variant-control families is visible inside the product scope;
 * false on timeout (some products have no options and proceed straight to
 * ATC). Bounded so we never block forever.
 */
export async function waitForVariantOptions(
  page: Page,
  emit: EventSink,
  timeoutMs = 20_000,
): Promise<boolean> {
  emit(ev('variant.options.wait_start', 'Waiting for variant options to render.', 'info', { timeoutMs }));
  const start = Date.now();

  // Manual polling loop instead of waitForFunction. When the page's execution
  // context is destroyed mid-hydration (SPA frameworks like Supreme's rebuild
  // the DOM after domcontentloaded), waitForFunction throws immediately and the
  // full timeout budget is never used. With evaluate + catch, a context-destroyed
  // error is treated as "not yet found" and the loop retries after 200ms, giving
  // the page time to settle.
  const checkVariants = (scopeSelectors: string[]) => {
    const isVisible = (el: Element | null): boolean => {
      if (!el) return false;
      const rect = (el as HTMLElement).getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return false;
      const style = window.getComputedStyle(el as HTMLElement);
      return style.visibility !== 'hidden' && style.display !== 'none';
    };
    const findScope = (): Element => {
      for (const sel of scopeSelectors) {
        const el = document.querySelector(sel);
        if (el && isVisible(el)) return el;
      }
      return document.body;
    };
    const scope = findScope();
    // A select with at least one non-disabled option.
    const selects = Array.from(scope.querySelectorAll('select')) as HTMLSelectElement[];
    for (const sel of selects) {
      if (!isVisible(sel)) continue;
      const enabledOpt = Array.from(sel.options).some(
        (o) => !o.disabled && o.value && o.value !== '',
      );
      if (enabledOpt) return true;
    }
    const radioContainers = Array.from(
      scope.querySelectorAll('#size-selector, [data-testid="size-selector"]'),
    );
    for (const container of radioContainers) {
      if (!isVisible(container)) continue;
      const availableRadio = container.querySelector(
        'input[type="radio"]:not([aria-disabled="true"])',
      ) as HTMLInputElement | null;
      if (availableRadio && !availableRadio.disabled) return true;
    }
    // Visible radio / role-option / variant-shaped button.
    const candidates = Array.from(
      scope.querySelectorAll(
        '[role="radio"], [role="option"], input[type="radio"], button[data-variant], button[data-option-value], label[for*="option" i]',
      ),
    );
    for (const el of candidates) {
      if (isVisible(el)) return true;
    }
    return false;
  };

  let ok = false;
  while (Date.now() - start < timeoutMs) {
    const found = await page.evaluate(checkVariants, PRODUCT_SCOPES).catch(() => false);
    if (found) {
      ok = true;
      break;
    }
    await page.waitForTimeout(200).catch(() => undefined);
  }

  emit(
    ev(
      ok ? 'variant.options.ready' : 'variant.options.absent',
      ok
        ? 'Variant options are present.'
        : 'No variant options rendered before timeout; proceeding (product may have none).',
      ok ? 'info' : 'warn',
      { durationMs: Date.now() - start },
    ),
  );
  return ok;
}

async function selectDropdown(scope: Locator, value: string): Promise<boolean> {
  const wanted = wantedValues(value);
  const selects = scope.locator('select');
  const count = await selects.count().catch(() => 0);
  for (let i = 0; i < count; i++) {
    const select = selects.nth(i);
    const options = await select
      .locator('option')
      .evaluateAll((els) =>
        els.map((option, index) => ({
          index,
          text: option.textContent ?? '',
          value: (option as HTMLOptionElement).value,
          disabled: (option as HTMLOptionElement).disabled,
        })),
      )
      .catch(() => []);
    const match = options.find(
      (option) =>
        !option.disabled &&
        wanted.some((candidate) =>
          [option.text, option.value].some((actual) => normalize(actual) === candidate),
        ),
    );
    if (!match) continue;
    await select.selectOption({ index: match.index }).catch(() => undefined);
    return true;
  }
  return false;
}

async function clickMatchingOption(
  page: Page,
  scope: Locator,
  value: string,
  clickMetrics?: ClickMetricsRecorder,
): Promise<boolean> {
  const wanted = wantedValues(value);
  const candidates = scope.locator('button, label, [role="radio"], [role="option"], [aria-label], [title]');
  const count = await candidates.count().catch(() => 0);
  for (let i = 0; i < count; i++) {
    const option = candidates.nth(i);
    const label = await option
      .evaluate((el) =>
        [
          el.textContent ?? '',
          el.getAttribute('aria-label') ?? '',
          el.getAttribute('title') ?? '',
        ].join(' '),
      )
      .catch(() => '');
    if (looksLikeGuideButton(label)) continue;
    if (!wanted.some((candidate) => normalize(label) === candidate || normalize(label).includes(candidate))) {
      continue;
    }
    if (await unavailable(option)) continue;
    // Scroll the option into view — on Kith / Supreme product pages the size
    // grid can be below the fold, and off-viewport clicks are silently dropped.
    await option.scrollIntoViewIfNeeded().catch(() => undefined);
    await trackedLocatorClick(page, option, {
      recorder: clickMetrics,
      purpose: 'variant_select',
      label: label.trim().slice(0, 80) || value,
    }).catch(() => undefined);
    return true;
  }

  const radios = scope.locator('input[type="radio"]');
  const radioCount = await radios.count().catch(() => 0);
  for (let i = 0; i < radioCount; i++) {
    const radio = radios.nth(i);
    const label = await radio.evaluate((el) => (el as HTMLInputElement).value ?? '').catch(() => '');
    if (!wanted.some((candidate) => normalize(label) === candidate)) continue;
    if (await unavailable(radio)) continue;
    await trackedCheck(page, radio, {
      recorder: clickMetrics,
      purpose: 'variant_select',
      label,
      force: true,
    }).catch(() => undefined);
    return true;
  }
  return false;
}

function requestedSizeFromOptions(
  options: Pick<CheckoutJobInput, 'variantOptions'>['variantOptions'],
): string | undefined {
  for (const [name, value] of Object.entries(options ?? {})) {
    const normalizedName = normalize(name);
    if (normalizedName.includes('size') || normalizedName.includes('shoe')) return value;
  }
  return Object.values(options ?? {})[0];
}

async function radioVariantCandidates(page: Page): Promise<RadioVariantCandidate[]> {
  return page
    .locator(SIZE_RADIO_SELECTOR)
    .evaluateAll((inputs) =>
      inputs
        .map((input, index) => {
          const radio = input as HTMLInputElement;
          const label = radio.id
            ? document.querySelector(`label[for="${CSS.escape(radio.id)}"]`)?.textContent ?? ''
            : '';
          return {
            index,
            value: radio.value ?? '',
            label,
            disabled:
              radio.disabled ||
              radio.getAttribute('aria-disabled') === 'true' ||
              radio.getAttribute('data-disabled') === 'true',
          };
        })
        .filter((candidate) => !candidate.disabled)
        .map(({ index, value, label }) => ({ index, value, label })),
    )
    .catch(() => []);
}

async function selectRadioVariant(
  page: Page,
  input: Pick<CheckoutJobInput, 'variantMode' | 'variantOptions'>,
  emit: EventSink,
  clickMetrics?: ClickMetricsRecorder,
): Promise<boolean> {
  const requestedSize =
    input.variantMode === 'override' ? requestedSizeFromOptions(input.variantOptions) : undefined;
  const candidates = await radioVariantCandidates(page);
  if (candidates.length === 0) return false;

  emit(
    ev('variant.radio.detected', 'Detected radio-input variant selector.', 'info', {
      count: candidates.length,
      requestedSize,
    }),
  );

  const match = buildRadioVariantMatch(candidates, requestedSize);
  if (!match) {
    emit(
      ev(
        'variant.radio.not_found',
        requestedSize
          ? `Requested radio variant "${requestedSize}" was not found.`
          : 'No available radio variant was found.',
        'error',
        { requestedSize },
      ),
    );
    return false;
  }

  const radio = page.locator(SIZE_RADIO_SELECTOR).nth(match.index);
  const id = await radio.getAttribute('id').catch(() => null);
  const label =
    id && id.length > 0
      ? page.locator(`label[for="${cssAttributeValue(id)}"]`).first()
      : null;

  if (label && (await label.isVisible().catch(() => false))) {
    await trackedLocatorClick(page, label, {
      recorder: clickMetrics,
      purpose: 'variant_select',
      selector: `label[for="${cssAttributeValue(id ?? '')}"]`,
      label: match.label || match.value,
    }).catch(() => undefined);
  } else {
    await trackedCheck(page, radio, {
      recorder: clickMetrics,
      purpose: 'variant_select',
      selector: SIZE_RADIO_SELECTOR,
      label: match.label || match.value,
      force: true,
    }).catch(() => undefined);
  }

  const checked = await radio.isChecked().catch(() => false);
  emit(
    ev(
      checked ? 'variant.radio.checked' : 'variant.radio.check_failed',
      checked
        ? 'Radio-input variant is checked.'
        : 'Radio-input variant did not become checked.',
      checked ? 'info' : 'error',
      { requestedSize, value: match.value, label: match.label },
    ),
  );
  return checked;
}

async function selectValue(
  page: Page,
  scope: Locator,
  value: string,
  clickMetrics?: ClickMetricsRecorder,
): Promise<boolean> {
  return (
    (await selectDropdown(scope, value)) ||
    (await clickMatchingOption(page, scope, value, clickMetrics))
  );
}

async function autoAvailable(
  page: Page,
  emit: EventSink,
  clickMetrics?: ClickMetricsRecorder,
): Promise<boolean> {
  emit(ev('variant.select.mode_auto_available', 'Using default or first available variant.'));
  if (await hasAvailableRadioVariants(page)) {
    const selected = await selectRadioVariant(
      page,
      { variantMode: 'auto_available', variantOptions: undefined },
      emit,
      clickMetrics,
    );
    if (!selected) return false;
    if (await waitForAddToCartEnabled(page, emit, 3_000)) {
      emit(ev('variant.select.auto_available.selected_available', 'Selected an available radio variant.'));
      return true;
    }
    emit(ev('variant.select.auto_available.none_found', 'Selected radio variant did not enable Add to Cart.', 'error'));
    return false;
  }

  if (await addToCartEnabled(page)) {
    emit(ev('variant.select.no_variant', 'No variant selector detected and Add to Cart is enabled.'));
    emit(ev('variant.select.auto_available.default_valid', 'Current/default variant can be added to cart.'));
    return true;
  }

  emit(ev('variant.select.auto_available.search_start', 'Searching for an available variant.', 'warn'));
  const scope = await productScope(page);
  const options = scope.locator('button, label, [role="radio"], [role="option"]');
  const count = Math.min(await options.count().catch(() => 0), 24);
  for (let i = 0; i < count; i++) {
    const option = options.nth(i);
    const label = await option
      .evaluate((el) =>
        [
          el.textContent ?? '',
          el.getAttribute('aria-label') ?? '',
          el.getAttribute('title') ?? '',
        ].join(' '),
      )
      .catch(() => '');
    if (looksLikeGuideButton(label)) continue;
    if (await unavailable(option)) continue;
    await trackedLocatorClick(page, option, {
      recorder: clickMetrics,
      purpose: 'variant_select',
      label: label.trim().slice(0, 80) || 'available variant option',
    }).catch(() => undefined);
    emit(ev('variant.select.auto_available.option_clicked', 'Clicked candidate variant option.'));
    if (await waitForAddToCartEnabled(page, emit, 2_500)) {
      emit(ev('variant.select.auto_available.selected_available', 'Selected an available variant.'));
      return true;
    }
  }
  emit(ev('variant.select.auto_available.none_found', 'No available variant found.', 'error'));
  return false;
}

export async function ensureAvailableVariant(
  page: Page,
  input: Pick<CheckoutJobInput, 'variantMode' | 'variantOptions'>,
  emit: EventSink,
  checkpoint: (name: string) => Promise<void>,
  clickMetrics?: ClickMetricsRecorder,
): Promise<void> {
  emit(
    ev('variant.select.start', 'Starting variant selection.', 'info', {
      mode: input.variantMode,
      requestedOptions: input.variantOptions ?? null,
    }),
  );

  // Store-adapter path: a matched adapter (e.g. Nike, whose sizes are hidden
  // radio inputs with paired labels) owns variant selection entirely.
  const adapter = resolveStoreAdapter(page.url());
  if (adapter?.selectVariant) {
    const ok = await adapter.selectVariant(page, input, emit, clickMetrics);
    await checkpoint('01b-variants-adapter');
    if (!ok) {
      throw new Error(`${adapter.name} variant selection failed.`);
    }
    emit(ev('variant.select.complete', 'Variant selection complete.'));
    return;
  }

  // Fast path: if ATC is already enabled there is no variant selector to wait
  // for (single-SKU stores like Supreme). Skip the option-grid wait entirely.
  // For stores where ATC starts disabled, allow up to 10 s for the grid to
  // hydrate — Supreme rebuilds the DOM post-DOMContentLoaded (SPA), and Kith
  // renders variants late on first paint. 1.5 s was insufficient for both.
  const atcReady = await addToCartEnabled(page);
  if (atcReady) {
    emit(ev('variant.select.fast_path', 'Add to Cart already enabled; skipping variant option wait.', 'info'));
  } else {
    await waitForVariantOptions(page, emit, 10_000);
  }

  if (input.variantMode !== 'override') {
    const ok = await autoAvailable(page, emit, clickMetrics);
    await checkpoint('01b-variants-auto-available');
    if (!ok) throw new Error('No available variant found; Add to Cart is disabled.');
    emit(ev('variant.select.complete', 'Variant selection complete.'));
    return;
  }

  emit(ev('variant.select.mode_override', 'Using requested variant override options.'));
  emit(ev('variant.select.override_enabled', 'Variant override enabled.'));

  if (await hasAvailableRadioVariants(page)) {
    const selected = await selectRadioVariant(page, input, emit, clickMetrics);
    await checkpoint('01b-variants-radio-selected');
    if (!selected) {
      throw new Error('Requested radio-input variant unavailable or not found.');
    }
    if (!(await checkedRadioVariant(page))) {
      throw new Error('Radio-input variant selection was not confirmed.');
    }
    if (!(await waitForAddToCartEnabled(page, emit, 3_000))) {
      throw new Error('Radio-input variant selected, but Add to Cart is disabled.');
    }
    emit(ev('variant.select.complete', 'Variant selection complete.'));
    return;
  }

  const scope = await productScope(page);
  for (const [name, value] of Object.entries(input.variantOptions ?? {})) {
    emit(ev('variant.select.option_start', `Selecting ${name}: ${value}.`, 'info', { name }));
    const selected = await selectValue(page, scope, value, clickMetrics);
    if (selected) {
      emit(ev('variant.select.option_selected', `Selected ${name}: ${value}.`, 'info', { name }));
    } else {
      emit(ev('variant.select.option_unavailable', `Requested ${name} option unavailable; continuing.`, 'warn', { name }));
      emit(ev('variant.select.continue_with_default', `Continuing with current/default ${name}.`, 'warn', { name }));
    }
  }

  // Wait for the variant change to take effect (ATC enabled + inline error
  // cleared) rather than a hard sleep. Falls back to autoAvailable if the
  // requested override didn't yield a buyable variant.
  if (!(await waitForAddToCartEnabled(page, emit, 3_000))) {
    emit(ev('variant.select.add_to_cart_disabled', 'Add to Cart is disabled after override.', 'warn'));
    emit(ev('variant.select.override_fallback_auto_available', 'Falling back to available variant search.', 'warn'));
    if (!(await autoAvailable(page, emit, clickMetrics))) {
      await checkpoint('01b-variants-selected');
      throw new Error('Requested variant unavailable and no fallback variant was found.');
    }
  }

  await checkpoint('01b-variants-selected');
  emit(ev('variant.select.complete', 'Variant selection complete.'));
}

export interface AddToCartReadiness {
  ready: boolean;
  reason: string;
}

/**
 * Comprehensive Add-to-Cart readiness: button exists, visible, enabled, has a
 * non-zero bounding box, is not covered by another element, and no blocking
 * modal is visible on the page. Polls every `pollMs` (default 250) up to
 * `timeoutMs` (default 20s). The first ATC-candidate selector that's visible
 * is the one we evaluate.
 *
 * Returns `{ ready: true }` on success. On timeout returns the last failing
 * condition so the caller can surface a precise reason.
 */
export async function waitForAddToCartReady(
  page: Page,
  emit: EventSink,
  opts: { timeoutMs?: number; pollMs?: number; profiler?: JobProfiler } = {},
): Promise<AddToCartReadiness> {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const pollMs = opts.pollMs ?? 250;
  opts.profiler?.count('addToCartReadyWaits');
  emit(
    ev('add_to_cart.ready.wait_start', 'Waiting for Add to Cart to be fully clickable.', 'info', {
      timeoutMs,
    }),
  );
  const start = Date.now();
  let lastReason = 'not-yet-evaluated';

  const blockingModalVisible = async (): Promise<boolean> => {
    return page
      .evaluate(() => {
        const visible = (el: Element | null) => {
          if (!el) return false;
          const r = (el as HTMLElement).getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return false;
          const s = window.getComputedStyle(el as HTMLElement);
          return s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0';
        };
        const SELECTORS = [
          '[role="dialog"]',
          '[aria-modal="true"]',
          '#onetrust-banner-sdk',
          '#CybotCookiebotDialog',
          '.osano-cm-window',
          '[id*="cookie-banner" i]',
          '[id*="cookie-consent" i]',
          '[class*="cookie-banner" i]',
          '[class*="cookie-consent" i]',
        ].join(',');
        for (const n of Array.from(document.querySelectorAll(SELECTORS))) {
          if (visible(n)) return true;
        }
        return false;
      })
      .catch(() => false);
  };

  while (Date.now() - start < timeoutMs) {
    // Find the first visible ATC-candidate locator.
    let atc: Locator | null = null;
    for (const selector of ADD_TO_CART) {
      const candidate = page.locator(selector).first();
      const visible = await candidate.isVisible().catch(() => false);
      if (!visible) continue;
      atc = candidate;
      break;
    }
    if (!atc) {
      lastReason = 'no-visible-add-to-cart-button';
    } else if ((await hasAvailableRadioVariants(page)) && !(await checkedRadioVariant(page))) {
      lastReason = 'radio-variant-not-selected';
    } else if (await variantInvalidOnPage(page)) {
      lastReason = 'variant-error-still-on-page';
    } else if (await unavailable(atc)) {
      lastReason = 'add-to-cart-marked-unavailable';
    } else if (!(await atc.isEnabled().catch(() => false))) {
      lastReason = 'add-to-cart-disabled';
    } else {
      // Scroll the button into view before the bounding-box / coverage check.
      // If the ATC button is below the fold (common on Kith and Nike product
      // pages with long descriptions), the sticky header sitting at y=0 is
      // returned as the covering element — a false positive. Scrolling first
      // ensures elementFromPoint reflects the viewport-accurate top element.
      await atc.scrollIntoViewIfNeeded().catch(() => undefined);
      emit(
        ev('add_to_cart.ready.scrolled', 'Scrolled Add to Cart button into view.', 'info', {
          durationMs: Date.now() - start,
        }),
      );
      const box = await atc.boundingBox().catch(() => null);
      if (!box || box.width === 0 || box.height === 0) {
        lastReason = 'add-to-cart-has-no-box';
      } else if (await blockingModalVisible()) {
        lastReason = 'blocking-modal-visible';
      } else {
        const covering = await getElementCoveringTarget(page, atc).catch(() => null);
        if (covering) {
          lastReason = `add-to-cart-covered-by-${covering.tagName.toLowerCase()}`;
          // Emit covering element details so logs name exactly what's on top.
          emit(
            ev('add_to_cart.ready.covered', 'Add to Cart button is covered by another element.', 'warn', {
              coveringTag: covering.tagName,
              coveringId: covering.id,
              coveringClass: covering.className?.slice(0, 120) ?? null,
              coveringRole: covering.role,
              coveringText: covering.textContent?.trim().slice(0, 80) ?? null,
              coveringAriaLabel: covering.ariaLabel,
            }),
          );
        } else {
          emit(
            ev('add_to_cart.ready.ok', 'Add to Cart is fully clickable.', 'info', {
              durationMs: Date.now() - start,
            }),
          );
          return { ready: true, reason: 'ready' };
        }
      }
    }
    await page.waitForTimeout(pollMs).catch(() => undefined);
  }

  emit(
    ev('add_to_cart.ready.timeout', 'Add to Cart did not become ready before timeout.', 'warn', {
      durationMs: Date.now() - start,
      reason: lastReason,
    }),
  );
  return { ready: false, reason: lastReason };
}
