/**
 * headed-decision.ts — pure resolver for "should this job launch a visible
 * Chromium window?"
 *
 * Kept free of config / logger imports so it can be unit-tested without
 * standing up the full worker environment.
 *
 * Inputs:
 *   - workerHeadless         WORKER_HEADLESS env value (true = headless gate).
 *   - liveViewHeaded         WORKER_LIVE_VIEW_HEADED env override (rare).
 *   - isLiveView             Per-job legacy `liveView` flag — diagnostics only.
 *   - visibleBrowserRequested Per-job UI toggle: "Open visible browser".
 *
 * Rules (in order):
 *   1. Per-job `visibleBrowser=true` opens a visible Chromium. This is the
 *      explicit per-run UI toggle; honoring it is the whole point.
 *   2. If WORKER_HEADLESS=false the worker is in "always-visible" mode by
 *      operator choice — open visible.
 *   3. If WORKER_HEADLESS=true and the operator set the explicit
 *      WORKER_LIVE_VIEW_HEADED=true escape hatch, a job with isLiveView=true
 *      still opens visible.
 *   4. Otherwise: headless. In particular, isLiveView alone does NOT open a
 *      window — live-view diagnostics (artifacts, slowMo, trace) still run,
 *      but the browser stays headless. This was the bug: passing
 *      `headed: isLiveView` directly opened a visible window even when
 *      WORKER_HEADLESS=true.
 */

export interface HeadedDecisionInput {
  /** Resolved value of WORKER_HEADLESS (true = headless). */
  workerHeadless: boolean;
  /** Per-job UI toggle ("Open visible browser"). */
  visibleBrowserRequested?: boolean;
  /** Legacy per-job live-view flag (diagnostics, not window-opening). */
  isLiveView?: boolean;
  /** Optional WORKER_LIVE_VIEW_HEADED override. */
  liveViewHeaded?: boolean;
}

export interface HeadedDecision {
  /** Final answer: open a visible Chromium window? */
  headed: boolean;
  /** Short tag explaining why, for logging. */
  reason:
    | 'visible_requested'
    | 'worker_headless_off'
    | 'live_view_headed_override'
    | 'headless_default';
}

export function resolveHeadedDecision(input: HeadedDecisionInput): HeadedDecision {
  const {
    workerHeadless,
    visibleBrowserRequested = false,
    isLiveView = false,
    liveViewHeaded = false,
  } = input;

  if (visibleBrowserRequested) {
    return { headed: true, reason: 'visible_requested' };
  }

  if (!workerHeadless) {
    return { headed: true, reason: 'worker_headless_off' };
  }

  if (isLiveView && liveViewHeaded) {
    return { headed: true, reason: 'live_view_headed_override' };
  }

  return { headed: false, reason: 'headless_default' };
}
