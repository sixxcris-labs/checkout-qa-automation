/**
 * safe-action.ts — the Find → Verify → Act → Confirm primitive.
 *
 * THE CORE RPA RULE: never click blindly. Before the bot acts on any element it
 * must establish that the element:
 *   1. exists           (the locator resolves to a node)
 *   2. is visible       (rendered, non-zero box, not display:none)
 *   3. is not covered   (the element at its centre point is itself or a descendant)
 *   4. is enabled       (not disabled / not aria-disabled)
 *
 * Only then does it Act. After acting it optionally Confirms — checks a
 * post-condition (URL changed, a new element appeared, a value was set) so the
 * caller knows the action actually took effect rather than silently no-op'd.
 *
 * Every step emits a JobEvent so the dashboard timeline shows exactly what the
 * bot saw and did. This is the auditable spine of the whole system.
 */
import type { Locator, Page } from 'playwright';
import type { JobEvent } from '@checkout-qa/shared';

/** Sink for the events this module produces. The runner collects + forwards them. */
export type EventSink = (event: JobEvent) => void;

function ev(
  step: string,
  message: string,
  level: JobEvent['level'] = 'info',
  data?: Record<string, unknown>,
): JobEvent {
  return { ts: new Date().toISOString(), step, level, message, data };
}

/** Raised when a verification gate fails. The runner turns this into a failed job. */
export class VerificationError extends Error {
  constructor(
    public readonly gate: 'exists' | 'visible' | 'covered' | 'enabled',
    message: string,
  ) {
    super(message);
    this.name = 'VerificationError';
  }
}

export interface VerifyOptions {
  /** Max time to wait for the element to satisfy the gates, ms. */
  timeoutMs?: number;
  /** Human-readable name of the element for logs ("checkout button"). */
  label: string;
}

/**
 * VERIFY: run all four gates against a locator. Throws VerificationError on the
 * first gate that fails. Returns nothing — success is "did not throw".
 */
export async function verify(
  page: Page,
  locator: Locator,
  emit: EventSink,
  opts: VerifyOptions,
): Promise<void> {
  const timeout = opts.timeoutMs ?? 10_000;
  const { label } = opts;

  // Gate 1 — exists. waitFor('attached') resolves once the node is in the DOM.
  try {
    await locator.first().waitFor({ state: 'attached', timeout });
  } catch {
    emit(ev('verify.exists', `"${label}" was not found in the DOM.`, 'error'));
    throw new VerificationError('exists', `Element not found: ${label}`);
  }

  const el = locator.first();

  // Gate 2 — visible.
  const visible = await el.isVisible();
  if (!visible) {
    emit(ev('verify.visible', `"${label}" exists but is not visible.`, 'error'));
    throw new VerificationError('visible', `Element not visible: ${label}`);
  }

  // Gate 3 — not covered. Check that the element at the centre point of our
  // target's bounding box is the target itself (or a descendant of it). If some
  // overlay / cookie banner / sticky header sits on top, this catches it.
  const box = await el.boundingBox();
  if (!box) {
    emit(ev('verify.covered', `"${label}" has no bounding box (zero-size?).`, 'error'));
    throw new VerificationError('covered', `Element has no box: ${label}`);
  }
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const isOnTop = await page.evaluate(
    ({ x, y }) => {
      const topEl = document.elementFromPoint(x, y);
      return { found: !!topEl, tag: topEl?.tagName ?? null };
    },
    { x: cx, y: cy },
  );
  // We can't cheaply prove DOM identity across the evaluate boundary, so we do a
  // pragmatic check: ask Playwright whether the locator itself is the topmost
  // element at that point via its built-in occlusion-aware check.
  const occluded = !(await el.isEnabled().catch(() => false))
    ? false // enabled check handles its own gate below
    : !(await isElementAtPointItself(page, el, cx, cy));
  if (!isOnTop.found || occluded) {
    emit(
      ev('verify.covered', `"${label}" appears to be covered by another element.`, 'warn', {
        topElementTag: isOnTop.tag,
      }),
    );
    throw new VerificationError('covered', `Element is covered: ${label}`);
  }

  // Gate 4 — enabled.
  const enabled = await el.isEnabled();
  if (!enabled) {
    emit(ev('verify.enabled', `"${label}" is disabled.`, 'error'));
    throw new VerificationError('enabled', `Element disabled: ${label}`);
  }

  emit(ev('verify.ok', `"${label}" passed all four verification gates.`));
}

/**
 * Helper: does the element occupy the given point as the topmost node?
 * Uses Playwright's evaluate to compare the hit-test result against the handle.
 */
async function isElementAtPointItself(
  page: Page,
  locator: Locator,
  x: number,
  y: number,
): Promise<boolean> {
  const handle = await locator.elementHandle();
  if (!handle) return false;
  try {
    return await page.evaluate(
      ({ el, px, py }) => {
        const top = document.elementFromPoint(px, py);
        if (!top) return false;
        // The target counts as "on top" if the hit element is the target,
        // contains the target, or is contained by the target.
        return el === top || el.contains(top) || top.contains(el);
      },
      { el: handle, px: x, py: y },
    );
  } finally {
    await handle.dispose();
  }
}

/* ------------------------------------------------------------------------- */
/* Act + Confirm                                                             */
/* ------------------------------------------------------------------------- */

export interface SafeClickOptions extends VerifyOptions {
  /**
   * Optional post-condition. Receives the page; resolve truthy to confirm the
   * click took effect (e.g. URL changed, a modal opened). If omitted, the click
   * is considered confirmed once Playwright's click promise resolves.
   */
  confirm?: (page: Page) => Promise<boolean>;
  /** Label for the confirm step in logs. */
  confirmLabel?: string;
}

/**
 * FIND is the caller's job (they pass the locator). VERIFY → ACT → CONFIRM here.
 * Use this for every click in the automation. Never call locator.click() directly.
 */
export async function safeClick(
  page: Page,
  locator: Locator,
  emit: EventSink,
  opts: SafeClickOptions,
): Promise<void> {
  await verify(page, locator, emit, opts);

  // ACT
  emit(ev('act.click', `Clicking "${opts.label}".`));
  await locator.first().click({ timeout: opts.timeoutMs ?? 10_000 });

  // CONFIRM
  if (opts.confirm) {
    const label = opts.confirmLabel ?? `${opts.label} click`;
    const ok = await opts.confirm(page).catch(() => false);
    if (!ok) {
      emit(ev('confirm.failed', `Could not confirm "${label}" took effect.`, 'error'));
      throw new VerificationError(
        'exists',
        `Post-click confirmation failed for: ${opts.label}`,
      );
    }
    emit(ev('confirm.ok', `Confirmed "${label}" took effect.`));
  }
}

export interface SafeFillOptions extends VerifyOptions {
  /** The value to type into the field. */
  value: string;
  /** If true, verify the field's value equals `value` after filling. Default true. */
  confirmValue?: boolean;
}

/**
 * VERIFY → ACT (fill) → CONFIRM (read back the value).
 * Use for every checkout form field. Reading the value back catches inputs that
 * are masked, transformed, or silently rejected (common with phone / ZIP fields).
 */
export async function safeFill(
  page: Page,
  locator: Locator,
  emit: EventSink,
  opts: SafeFillOptions,
): Promise<void> {
  await verify(page, locator, emit, { label: opts.label, timeoutMs: opts.timeoutMs });

  // ACT — fill() clears then types, and waits for the element to be editable.
  emit(ev('act.fill', `Filling "${opts.label}".`));
  await locator.first().fill(opts.value, { timeout: opts.timeoutMs ?? 10_000 });

  // CONFIRM
  if (opts.confirmValue !== false) {
    const actual = await locator.first().inputValue().catch(() => null);
    // Some fields normalise input (strip spaces in ZIP, format phone). Treat a
    // non-empty value as acceptable but log when it differs from what we sent.
    if (actual === null || actual.length === 0) {
      emit(ev('confirm.failed', `"${opts.label}" is empty after fill.`, 'error'));
      throw new VerificationError('exists', `Fill did not take for: ${opts.label}`);
    }
    if (actual !== opts.value) {
      emit(
        ev(
          'confirm.normalised',
          `"${opts.label}" value was normalised by the page.`,
          'warn',
          { sent: opts.value, stored: actual },
        ),
      );
    } else {
      emit(ev('confirm.ok', `Confirmed "${opts.label}" value was set.`));
    }
  }
}

/**
 * FIND helper: try a list of candidate selectors and return the first locator
 * that resolves to a visible element. Stores vary wildly, so the Shopify module
 * passes ranked selector lists rather than a single brittle selector.
 */
export async function findFirstVisible(
  page: Page,
  selectors: string[],
  emit: EventSink,
  label: string,
  timeoutMsPerSelector = 2_000,
): Promise<Locator | null> {
  for (const selector of selectors) {
    const locator = page.locator(selector);
    try {
      await locator.first().waitFor({ state: 'visible', timeout: timeoutMsPerSelector });
      emit(ev('find.hit', `Found "${label}" via selector.`, 'info', { selector }));
      return locator;
    } catch {
      // try the next candidate
    }
  }
  emit(
    ev('find.miss', `Could not find "${label}" with any known selector.`, 'warn', {
      tried: selectors,
    }),
  );
  return null;
}

export { ev as makeEvent };
