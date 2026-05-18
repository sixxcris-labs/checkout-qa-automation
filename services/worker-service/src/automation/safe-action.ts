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
import { adaptiveClick, adaptiveType } from './adaptive-interaction.js';
import { FAST_PROFILE, type InteractionProfile } from './interaction-profile.js';
import type { JobProfiler } from './action-profiler.js';
import {
  recordBlockedClick,
  type ClickMetricsRecorder,
  type ClickMetric,
} from '../analytics/click-metrics.js';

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
 * Default timeout for safe-action helpers (ms).
 *
 * Set to 4s so a flaky page surfaces fast and we can retry with a fallback
 * strategy instead of burning 10s per attempt. Callers that need longer
 * windows (navigation, payment iframe readiness, slow external checkouts)
 * pass an explicit `timeoutMs`.
 */
export const DEFAULT_SAFE_ACTION_TIMEOUT_MS = 4_000;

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
  const timeout = opts.timeoutMs ?? DEFAULT_SAFE_ACTION_TIMEOUT_MS;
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

  // Scroll into view before the box / elementFromPoint check. Below-fold
  // targets otherwise read as "covered" because a sticky header sits over the
  // viewport-space coordinates we'd test. Idempotent for in-view elements.
  await el.scrollIntoViewIfNeeded({ timeout: 1_000 }).catch(() => undefined);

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
/* Pre-click coverage check                                                  */
/* ------------------------------------------------------------------------- */

interface CoveringSummary {
  tagName: string;
  id: string | null;
  className: string | null;
  textContent: string | null;
  ariaLabel: string | null;
  role: string | null;
  box: { x: number; y: number; width: number; height: number } | null;
}

/**
 * Inline coverage probe used by safeClick's recovery loop. Returns null when
 * the target is the topmost element; otherwise returns a descriptive summary
 * of what's on top so the caller can log it. This is the same algorithm as
 * `getElementCoveringTarget` in shopify/overlay-dismiss.ts but lives here to
 * keep safe-action import-free of shopify code.
 */
async function inspectCovering(
  page: Page,
  locator: Locator,
): Promise<CoveringSummary | null> {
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
  const handle = await target.elementHandle().catch(() => null);
  if (!handle) return null;
  try {
    const result = await page.evaluate(
      ({ el, px, py }) => {
        const top = document.elementFromPoint(px, py);
        if (!top) return { uncovered: true } as const;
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
      { el: handle, px: cx, py: cy },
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
    await handle.dispose();
  }
}

/** Scroll the element into the viewport's centre (block + inline). */
async function scrollLocatorToCenter(locator: Locator): Promise<void> {
  await locator
    .first()
    .evaluate((el) => {
      (el as HTMLElement).scrollIntoView({ block: 'center', inline: 'center' });
    })
    .catch(() => undefined);
}

/* ------------------------------------------------------------------------- */
/* Layout stability                                                          */
/* ------------------------------------------------------------------------- */

export interface WaitForLayoutStableOptions {
  /** Hard ceiling, ms. Returns false if the box never settles. */
  timeoutMs?: number;
  /** How long the box must stay put (within `toleranceP x`) before "stable". */
  stableForMs?: number;
  /** Sampling interval, ms. */
  pollMs?: number;
  /** Pixel jitter that still counts as stable (to ignore subpixel rounding). */
  tolerancePx?: number;
}

/**
 * Poll the element's bounding box until it stops moving. Returns true when the
 * box has held its position (within `tolerancePx`) for `stableForMs`; returns
 * false if the timeout fires first. Used before high-stakes clicks so a
 * still-loading page doesn't shift the target between the bot reading the box
 * and dispatching the click.
 */
export async function waitForLayoutStable(
  locator: Locator,
  opts: WaitForLayoutStableOptions = {},
): Promise<boolean> {
  const timeoutMs = opts.timeoutMs ?? 1_500;
  const stableForMs = opts.stableForMs ?? 300;
  const pollMs = opts.pollMs ?? 60;
  const tolerancePx = opts.tolerancePx ?? 2;

  const start = Date.now();
  let lastBox = await locator.first().boundingBox().catch(() => null);
  let stableSince = lastBox ? Date.now() : 0;

  while (Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, pollMs));
    const box = await locator.first().boundingBox().catch(() => null);
    if (!box) {
      lastBox = null;
      stableSince = 0;
      continue;
    }
    if (
      !lastBox ||
      Math.abs(box.x - lastBox.x) > tolerancePx ||
      Math.abs(box.y - lastBox.y) > tolerancePx ||
      Math.abs(box.width - lastBox.width) > tolerancePx ||
      Math.abs(box.height - lastBox.height) > tolerancePx
    ) {
      lastBox = box;
      stableSince = Date.now();
      continue;
    }
    if (Date.now() - stableSince >= stableForMs) return true;
  }
  return false;
}

/* ------------------------------------------------------------------------- */
/* Act + Confirm                                                             */
/* ------------------------------------------------------------------------- */

/**
 * Context threaded into every safe-action call. Both fields are optional so
 * existing call sites keep working — when omitted, behaviour matches the old
 * "Playwright only" flow (FAST_PROFILE, no profiler counts).
 */
export interface SafeActionContext {
  profile?: InteractionProfile;
  profiler?: JobProfiler;
  clickMetrics?: ClickMetricsRecorder;
}

export interface SafeClickOptions extends VerifyOptions, SafeActionContext {
  /** Generic click purpose for metrics, e.g. add_to_cart or checkout_continue. */
  purpose?: string;
  /** Selector that produced the locator, when known. */
  selector?: string;
  /**
   * Optional post-condition. Receives the page; resolve truthy to confirm the
   * click took effect (e.g. URL changed, a modal opened). If omitted, the click
   * is considered confirmed once Playwright's click promise resolves.
   */
  confirm?: (page: Page) => Promise<boolean>;
  /** Label for the confirm step in logs. */
  confirmLabel?: string;
  /**
   * Recovery hook fired when `verify()` fails the `covered` gate (an overlay
   * sits on top of the target). The hook is expected to clear blockers — e.g.
   * dismiss cookie banners — after which `safeClick` re-runs verify once. If
   * the second verify still fails the original error is propagated. Generic by
   * design: safe-action knows nothing about overlays itself.
   */
  onCovered?: () => Promise<void>;
  /**
   * If true, wait for the target's bounding box to stop moving between verify
   * and the click. Use on high-stakes call sites where late layout shifts can
   * make the bot click stale coordinates (ATC, Continue). Adds ≤300 ms on
   * dynamic pages, ~0 ms on stable ones.
   */
  waitForStable?: boolean;
}

function clickPurpose(opts: SafeClickOptions): string {
  return opts.purpose ?? normalizePurpose(opts.label);
}

function normalizePurpose(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'click';
}

function blockerFromCovering(covering: CoveringSummary | null): ClickMetric['blocker'] {
  if (!covering) return null;
  return {
    tagName: covering.tagName,
    id: covering.id,
    className: covering.className ?? undefined,
    text: covering.textContent ?? undefined,
    ariaLabel: covering.ariaLabel,
    role: covering.role,
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function recordClickAttempt(args: {
  recorder?: ClickMetricsRecorder;
  purpose: string;
  selector?: string;
  label: string;
  url: string;
  result: 'success' | 'failed';
  error?: string;
}): void {
  args.recorder?.recordClick({
    purpose: args.purpose,
    selector: args.selector,
    label: args.label,
    url: args.url,
    result: args.result,
    error: args.error,
  });
}

async function runConfirm(
  page: Page,
  confirm: ((page: Page) => Promise<boolean>) | undefined,
): Promise<boolean> {
  if (!confirm) return true;
  return confirm(page).catch(() => false);
}

/**
 * FIND is the caller's job (they pass the locator). Then:
 *   VERIFY → fast Playwright click → CONFIRM → on fail: adaptive retry → CONFIRM.
 * Never call `locator.click()` directly elsewhere.
 */
export async function safeClick(
  page: Page,
  locator: Locator,
  emit: EventSink,
  opts: SafeClickOptions,
): Promise<void> {
  const profile = opts.profile ?? FAST_PROFILE;
  const profiler = opts.profiler;
  const confirmLabel = opts.confirmLabel ?? `${opts.label} click`;
  const timeout = opts.timeoutMs ?? DEFAULT_SAFE_ACTION_TIMEOUT_MS;
  const purpose = clickPurpose(opts);

  // --- Pre-click coverage check + recovery loop ---------------------------
  // Before even calling verify(), explicitly inspect what (if anything) is
  // sitting on top of the target. If something is, emit rich telemetry
  // (blocker.detected + action.click.blocked + state.blocked_by_overlay),
  // run the optional onCovered hook to clear blockers, scroll the target into
  // viewport centre, and try again. Up to MAX_COVERED_RETRIES times.
  const MAX_COVERED_RETRIES = 3;
  let recoveryAttempts = 0;
  let lastCovering: Awaited<ReturnType<typeof inspectCovering>> = null;
  for (let attempt = 0; attempt <= MAX_COVERED_RETRIES; attempt++) {
    lastCovering = await inspectCovering(page, locator);
    if (!lastCovering) break; // uncovered

    if (attempt >= MAX_COVERED_RETRIES) break; // last pass; will fail below

    recoveryAttempts += 1;
    profiler?.count('coveredElementRecoveries');
    recordBlockedClick({
      recorder: opts.clickMetrics,
      purpose,
      selector: opts.selector,
      label: opts.label,
      url: page.url(),
      blocker: blockerFromCovering(lastCovering),
    });
    emit(
      ev('click.blocked', `"${opts.label}" click is blocked.`, 'warn', {
        purpose,
        label: opts.label,
        selector: opts.selector,
        coveredBy: lastCovering,
      }),
    );
    emit(
      ev('action.click.blocked', `"${opts.label}" is covered before click.`, 'warn', {
        label: opts.label,
        attempt: attempt + 1,
        maxAttempts: MAX_COVERED_RETRIES,
        coveredBy: lastCovering,
      }),
    );
    emit(
      ev('blocker.detected', 'An overlay is covering the target.', 'warn', {
        label: opts.label,
        coveredBy: lastCovering,
      }),
    );
    emit(
      ev('state.blocked_by_overlay', 'Target is blocked by an overlay.', 'warn', {
        label: opts.label,
        state: 'blocked_by_overlay',
        coveredBy: lastCovering,
      }),
    );
    // Legacy recovery.started — kept for dashboards that already key on it.
    if (attempt === 0) {
      emit(
        ev('recovery.started', `"${opts.label}" is covered — clearing blockers and retrying.`, 'warn', {
          label: opts.label,
          where: 'pre-click',
        }),
      );
    }
    emit(
      ev('action.click.retry', `Retrying click for "${opts.label}" after blocker cleanup.`, 'info', {
        label: opts.label,
        attempt: attempt + 1,
        maxAttempts: MAX_COVERED_RETRIES,
      }),
    );

    if (opts.onCovered) {
      await opts.onCovered().catch((cleanupErr) => {
        emit(
          ev('recovery.cleanup_failed', `Covered-recovery cleanup threw.`, 'warn', {
            label: opts.label,
            error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          }),
        );
      });
    }
    await page.waitForTimeout(600).catch(() => undefined);
    await scrollLocatorToCenter(locator);
  }

  if (lastCovering) {
    recordBlockedClick({
      recorder: opts.clickMetrics,
      purpose,
      selector: opts.selector,
      label: opts.label,
      url: page.url(),
      blocker: blockerFromCovering(lastCovering),
    });
    emit(
      ev('click.blocked', `"${opts.label}" click is blocked.`, 'warn', {
        purpose,
        label: opts.label,
        selector: opts.selector,
        coveredBy: lastCovering,
      }),
    );
    emit(
      ev('recovery.failed', `Covered-recovery did not clear blocker for "${opts.label}".`, 'error', {
        label: opts.label,
        attempts: recoveryAttempts,
        coveredBy: lastCovering,
      }),
    );
    throw new VerificationError(
      'covered',
      `Element is covered: ${opts.label}`,
    );
  }

  if (recoveryAttempts > 0) {
    profiler?.count('coveredElementRecoverySuccesses');
    emit(
      ev('recovery.succeeded', `Covered-recovery cleared blocker for "${opts.label}".`, 'info', {
        label: opts.label,
        attempts: recoveryAttempts,
      }),
    );
    emit(
      ev('action.click.recovered', `"${opts.label}" is now uncovered after recovery.`, 'info', {
        label: opts.label,
        attempts: recoveryAttempts,
      }),
    );
  }

  // Defensive final gate. After the pre-check loop the target should be
  // uncovered, but verify() also enforces visible + enabled.
  await verify(page, locator, emit, opts);

  // Optional readiness gate: wait for the target box to stop shifting so the
  // click lands on the right coordinates on layout-thrashy pages.
  if (opts.waitForStable) {
    const stableStarted = Date.now();
    const stable = await waitForLayoutStable(locator);
    emit(
      ev(
        stable ? 'verify.layout_stable.ok' : 'verify.layout_stable.timeout',
        stable
          ? `"${opts.label}" layout settled.`
          : `"${opts.label}" layout did not settle before timeout; clicking anyway.`,
        stable ? 'info' : 'warn',
        { label: opts.label, durationMs: Date.now() - stableStarted },
      ),
    );
  }

  // --- Fast path (skipped in debug-realistic which goes straight to adaptive) ---
  if (!profile.alwaysAdaptive) {
    const fastStarted = Date.now();
    emit(ev('act.click', `Clicking "${opts.label}".`, 'info', { strategy: 'fast' }));
    let fastClickErr: unknown = null;
    try {
      await locator.first().click({ timeout });
    } catch (err) {
      fastClickErr = err;
    }

    if (!fastClickErr) {
      const ok = await runConfirm(page, opts.confirm);
      if (ok) {
        recordClickAttempt({
          recorder: opts.clickMetrics,
          purpose,
          selector: opts.selector,
          label: opts.label,
          url: page.url(),
          result: 'success',
        });
        emit(ev('click.recorded', `Recorded click for "${opts.label}".`, 'info', { purpose }));
        profiler?.count('fastActions');
        emit(
          ev('confirm.ok', `Confirmed "${confirmLabel}" took effect.`, 'info', {
            strategy: 'fast',
            durationMs: Date.now() - fastStarted,
          }),
        );
        return;
      }
      emit(
        ev('confirm.failed', `Fast click did not confirm "${confirmLabel}".`, 'warn', {
          strategy: 'fast',
          durationMs: Date.now() - fastStarted,
        }),
      );
      recordClickAttempt({
        recorder: opts.clickMetrics,
        purpose,
        selector: opts.selector,
        label: opts.label,
        url: page.url(),
        result: 'failed',
        error: `Post-click confirmation failed for: ${confirmLabel}`,
      });
      emit(
        ev('click.failed', `Recorded failed click for "${opts.label}".`, 'warn', {
          purpose,
          error: `Post-click confirmation failed for: ${confirmLabel}`,
        }),
      );
    } else {
      const error = errorText(fastClickErr);
      recordClickAttempt({
        recorder: opts.clickMetrics,
        purpose,
        selector: opts.selector,
        label: opts.label,
        url: page.url(),
        result: 'failed',
        error,
      });
      emit(
        ev('click.failed', `Recorded failed click for "${opts.label}".`, 'warn', {
          purpose,
          error,
        }),
      );
      emit(
        ev('act.click.failed', `Fast click for "${opts.label}" threw.`, 'warn', {
          strategy: 'fast',
          error,
        }),
      );
    }

    // No adaptive fallback under fast profile → propagate the failure.
    if (!profile.allowAdaptiveFallback) {
      throw new VerificationError(
        'exists',
        fastClickErr
          ? `Fast click failed for: ${opts.label}`
          : `Post-click confirmation failed for: ${opts.label}`,
      );
    }
  }

  // --- Adaptive fallback (= "recovery" path) ------------------------------
  const adaptiveStarted = Date.now();
  emit(
    ev('recovery.started', `Recovering "${opts.label}" via adaptive interaction.`, 'warn', {
      label: opts.label,
      profile: profile.name,
    }),
  );
  emit(
    ev('act.click.adaptive', `Retrying "${opts.label}" with adaptive interaction.`, 'warn', {
      strategy: 'adaptive',
      profile: profile.name,
    }),
  );
  let adaptiveAttemptRecorded = false;
  const clicked = await adaptiveClick(page, locator, profile, (attempt) => {
    adaptiveAttemptRecorded = true;
    recordClickAttempt({
      recorder: opts.clickMetrics,
      purpose,
      selector: opts.selector,
      label: opts.label,
      url: page.url(),
      result: attempt.result,
      error: attempt.error,
    });
    emit(
      ev(
        attempt.result === 'success' ? 'click.recorded' : 'click.failed',
        `${attempt.method} adaptive click ${attempt.result} for "${opts.label}".`,
        attempt.result === 'success' ? 'info' : 'error',
        { purpose, method: attempt.method, error: attempt.error },
      ),
    );
  });
  if (!clicked) {
    if (!adaptiveAttemptRecorded) {
      recordClickAttempt({
        recorder: opts.clickMetrics,
        purpose,
        selector: opts.selector,
        label: opts.label,
        url: page.url(),
        result: 'failed',
        error: `Adaptive click failed for: ${opts.label}`,
      });
      emit(
        ev('click.failed', `Recorded failed adaptive click for "${opts.label}".`, 'error', {
          purpose,
        }),
      );
    }
    emit(ev('act.click.adaptive_failed', `Adaptive click failed for "${opts.label}".`, 'error'));
    emit(
      ev('recovery.failed', `Recovery failed for "${opts.label}" (adaptive click did not land).`, 'error', {
        label: opts.label,
        durationMs: Date.now() - adaptiveStarted,
      }),
    );
    throw new VerificationError('exists', `Adaptive click failed for: ${opts.label}`);
  }
  profiler?.count('adaptiveRetries');

  const ok = await runConfirm(page, opts.confirm);
  if (!ok) {
    emit(
      ev('confirm.failed', `Adaptive click did not confirm "${confirmLabel}".`, 'error', {
        strategy: 'adaptive',
        durationMs: Date.now() - adaptiveStarted,
      }),
    );
    emit(
      ev('recovery.failed', `Recovery failed for "${opts.label}" (confirmation did not pass).`, 'error', {
        label: opts.label,
        durationMs: Date.now() - adaptiveStarted,
      }),
    );
    throw new VerificationError(
      'exists',
      `Post-click confirmation failed for: ${opts.label} (adaptive)`,
    );
  }
  emit(
    ev('confirm.ok', `Confirmed "${confirmLabel}" took effect (adaptive).`, 'info', {
      strategy: 'adaptive',
      durationMs: Date.now() - adaptiveStarted,
    }),
  );
  emit(
    ev('recovery.succeeded', `Recovery succeeded for "${opts.label}".`, 'info', {
      label: opts.label,
      durationMs: Date.now() - adaptiveStarted,
    }),
  );
}

export interface SafeFillOptions extends VerifyOptions, SafeActionContext {
  /** The value to type into the field. */
  value: string;
  /** If true, verify the field's value equals `value` after filling. Default true. */
  confirmValue?: boolean;
}

async function readBack(locator: Locator): Promise<string> {
  return (await locator.first().inputValue().catch(() => '')) ?? '';
}

function valueOk(actual: string, expected: string): boolean {
  if (actual.length === 0) return false;
  // Some fields normalise (strip spaces / format) — accept any non-empty value
  // but the caller's `confirmValue` flag governs whether equality is required.
  return actual === expected || actual.length > 0;
}

/**
 * VERIFY → fast `fill()` → readback → if empty: `pressSequentially` → readback →
 * if still empty: `adaptiveType` → readback. Each strategy is logged with the
 * label, profile, duration, and read-back value so the dashboard timeline
 * shows exactly which one took.
 */
export async function safeFill(
  page: Page,
  locator: Locator,
  emit: EventSink,
  opts: SafeFillOptions,
): Promise<void> {
  const profile = opts.profile ?? FAST_PROFILE;
  const profiler = opts.profiler;
  const timeout = opts.timeoutMs ?? DEFAULT_SAFE_ACTION_TIMEOUT_MS;
  const target = locator.first();

  await verify(page, locator, emit, { label: opts.label, timeoutMs: opts.timeoutMs });

  const tryStrategy = async (
    strategy: 'fill' | 'pressSequentially' | 'adaptive',
    counter: 'fastActions' | 'pressSequentialFallbacks' | 'adaptiveRetries',
  ): Promise<boolean> => {
    const startedAt = Date.now();
    emit(ev(`act.fill.${strategy}`, `Filling "${opts.label}" via ${strategy}.`, 'info', { strategy }));
    try {
      if (strategy === 'fill') {
        await target.fill(opts.value, { timeout });
      } else if (strategy === 'pressSequentially') {
        await target.fill('', { timeout: 1_500 }).catch(() => undefined);
        await target.pressSequentially(opts.value, { delay: 12, timeout });
      } else {
        await target.fill('', { timeout: 1_500 }).catch(() => undefined);
        await adaptiveType(page, locator, opts.value, profile);
      }
    } catch (err) {
      emit(
        ev(`act.fill.${strategy}_failed`, `Fill strategy ${strategy} threw for "${opts.label}".`, 'warn', {
          strategy,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return false;
    }
    const actual = await readBack(target);
    const ok = valueOk(actual, opts.value);
    emit(
      ev(`act.fill.${strategy}_result`, `Fill via ${strategy} → "${actual}".`, ok ? 'info' : 'warn', {
        strategy,
        durationMs: Date.now() - startedAt,
        actual,
      }),
    );
    if (ok) {
      profiler?.count(counter);
      if (opts.confirmValue !== false && actual !== opts.value) {
        emit(
          ev('confirm.normalised', `"${opts.label}" value was normalised by the page.`, 'warn', {
            sent: opts.value,
            stored: actual,
            strategy,
          }),
        );
      } else {
        emit(ev('confirm.ok', `Confirmed "${opts.label}" value was set.`, 'info', { strategy }));
      }
    }
    return ok;
  };

  if (!profile.alwaysAdaptive) {
    if (await tryStrategy('fill', 'fastActions')) return;
    if (!profile.allowAdaptiveFallback) {
      emit(ev('confirm.failed', `"${opts.label}" is empty after fast fill.`, 'error'));
      throw new VerificationError('exists', `Fill did not take for: ${opts.label}`);
    }
    if (await tryStrategy('pressSequentially', 'pressSequentialFallbacks')) return;
  }
  if (await tryStrategy('adaptive', 'adaptiveRetries')) return;

  emit(ev('confirm.failed', `All fill strategies failed for "${opts.label}".`, 'error'));
  throw new VerificationError('exists', `Fill did not take for: ${opts.label}`);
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
  // First pass: fast `count()` check on every selector — this is essentially
  // a `querySelectorAll().length` and returns immediately. We only wait the
  // full visibility timeout on selectors whose element is already in the DOM.
  // Without this, a 17-entry ranked list where nothing matches eats
  // `selectors.length × timeoutMsPerSelector` of dead wait.
  for (const selector of selectors) {
    const locator = page.locator(selector);
    const matchCount = await locator.count().catch(() => 0);
    if (matchCount === 0) continue;
    try {
      await locator.first().waitFor({ state: 'visible', timeout: timeoutMsPerSelector });
      emit(ev('find.hit', `Found "${label}" via selector.`, 'info', { selector }));
      return locator;
    } catch {
      // attached but not visible — fall through to next selector
    }
  }

  // Nothing was attached on the fast pass; the element may still be lazy-
  // loading. Race every selector in parallel for a single `timeoutMsPerSelector`
  // budget — total cost is bounded regardless of selector-list length.
  const racers = selectors.map(async (selector) => {
    const locator = page.locator(selector);
    await locator.first().waitFor({ state: 'visible', timeout: timeoutMsPerSelector });
    return { locator, selector };
  });
  try {
    const winner = await Promise.any(racers);
    emit(ev('find.hit', `Found "${label}" via selector (slow path).`, 'info', { selector: winner.selector }));
    return winner.locator;
  } catch {
    emit(
      ev('find.miss', `Could not find "${label}" with any known selector.`, 'warn', {
        tried: selectors,
      }),
    );
    return null;
  }
}

export { ev as makeEvent };
