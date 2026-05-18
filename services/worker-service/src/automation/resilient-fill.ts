import type { Locator, Page } from 'playwright';
import type { JobEvent } from '@checkout-qa/shared';
import { makeEvent as ev } from './safe-action.js';

type EventSink = (event: JobEvent) => void;

export interface ResilientFillOptions {
  label: string;
  value: string;
  covered?: () => Promise<void>;
}

export function isCoveredFillError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return (
    message.includes('covered') ||
    message.includes('intercepts pointer events') ||
    message.includes('subtree intercepts pointer events')
  );
}

function fieldSlug(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

async function setValueThroughDom(
  page: Page,
  locator: Locator,
  value: string,
  label: string,
): Promise<void> {
  const element = await locator.first().elementHandle();
  if (!element) throw new Error(`Could not resolve element for ${label}`);

  await page.evaluate(
    ({ el, val }) => {
      const input = el as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
      input.focus();
      input.value = val;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      input.blur();
    },
    { el: element, val: value },
  );
}

async function fieldKind(locator: Locator): Promise<'select' | 'input'> {
  const tagName = await locator
    .first()
    .evaluate((el) => el.tagName.toLowerCase())
    .catch(() => null);
  return tagName === 'select' ? 'select' : 'input';
}

async function fillOrSelect(locator: Locator, value: string, kind: 'select' | 'input'): Promise<void> {
  if (kind === 'select') {
    await locator.first().selectOption([{ value }, { label: value }], { timeout: 5_000 });
    return;
  }
  await locator.first().fill(value, { timeout: 5_000 });
}

async function forceFillOrSelect(
  locator: Locator,
  value: string,
  kind: 'select' | 'input',
): Promise<void> {
  if (kind === 'select') {
    await locator.first().selectOption([{ value }, { label: value }], { force: true, timeout: 5_000 });
    return;
  }
  await locator.first().fill(value, { timeout: 5_000 });
}

async function verifiedValue(
  locator: Locator,
  value: string,
  label: string,
  kind: 'select' | 'input',
): Promise<void> {
  const actualValue = await locator.first().inputValue().catch(() => '');
  if (kind === 'select' && actualValue.length > 0) return;
  if (actualValue !== value) {
    throw new Error(`Failed to set ${label}; expected "${value}", got "${actualValue}"`);
  }
}

export async function resilientFill(
  page: Page,
  locator: Locator,
  emit: EventSink,
  opts: ResilientFillOptions,
): Promise<void> {
  const target = locator.first();
  const kind = await fieldKind(target);

  await target.scrollIntoViewIfNeeded().catch(() => undefined);
  emit(ev('fill.retry.escape_overlay', `Pressing Escape before filling "${opts.label}".`));
  await page.keyboard.press('Escape').catch(() => undefined);
  await page.waitForTimeout(300);

  try {
    await fillOrSelect(target, opts.value, kind);
    await verifiedValue(target, opts.value, opts.label, kind);
    return;
  } catch (err) {
    if (!isCoveredFillError(err)) throw err;

    emit(ev('fill.retry.covered', `"${opts.label}" is covered; retrying with overlay recovery.`, 'warn', {
      field: fieldSlug(opts.label),
    }));
    await opts.covered?.().catch(() => undefined);
  }

  emit(ev('fill.retry.escape_overlay', `Pressing Escape to close overlay for "${opts.label}".`, 'warn'));
  await page.keyboard.press('Escape').catch(() => undefined);
  await page.waitForTimeout(300);

  try {
    emit(ev('fill.retry.force', `Force focusing "${opts.label}" before fill.`, 'warn'));
    await target.click({ force: true, timeout: 3_000 });
    await forceFillOrSelect(target, opts.value, kind);
    await verifiedValue(target, opts.value, opts.label, kind);
    emit(ev('fill.retry.success', `Filled "${opts.label}" after covered-field retry.`, 'info'));
    return;
  } catch (err) {
    if (!isCoveredFillError(err)) {
      const message = err instanceof Error ? err.message : String(err);
      emit(ev('fill.retry.force_failed', `Force fill failed for "${opts.label}": ${message}`, 'warn'));
    }
  }

  emit(ev('fill.retry.dom_fallback', `Using DOM value fallback for "${opts.label}".`, 'warn'));
  await setValueThroughDom(page, target, opts.value, opts.label);
  await verifiedValue(target, opts.value, opts.label, kind);
  emit(ev('fill.retry.success', `Filled "${opts.label}" through DOM fallback.`, 'info'));
}
