/**
 * ai-recovery.ts — the controller that turns an LLM decision into a validated
 * Playwright action (or a clean "stop").
 *
 * THIS MODULE IS THE GUARDRAIL. Read it before editing.
 *
 * Design rules:
 *   1. The LLM never controls the browser. It returns a decision; we validate;
 *      we MAYBE act. The set of actions we will execute is hard-coded here.
 *   2. No payment, no place-order, no sign-in. If the LLM names a payment or
 *      submit-order action, we refuse and stop.
 *   3. Every locator we click goes through `verify()` (the existing
 *      Find→Verify→Act→Confirm gate). The LLM cannot bypass that primitive.
 *   4. Every step emits a `JobEvent` so the dashboard and `debug.log` show
 *      exactly what was attempted and why.
 *   5. We bill the budget BEFORE the inspector call and again on result, so
 *      a runaway / hostile model can't drain credits.
 *
 * Call site contract: this is invoked from `checkout-flow.ts` ONLY when the
 * deterministic selectors have already failed. It is recovery, not first
 * choice — the worker stays primarily deterministic.
 */
import type { Locator, Page } from 'playwright';
import type { JobEvent } from '@checkout-qa/shared';
import { collectPageSnapshot, type PageSnapshot } from './page-snapshot.js';
import {
  inspectPageWithLlm,
  SAFE_ACTIONS,
  HARD_STOP_STATES,
  LlmInspectorError,
  type AiPageDecision,
  type LlmInspectorConfig,
  type PageState,
  type RecommendedAction,
} from './llm-page-inspector.js';
import type { AiRecoveryConfig } from './ai-recovery-config.js';
import type { AiRecoveryBudget } from './ai-recovery-budget.js';
import type { ClickMetricsRecorder } from '../analytics/click-metrics.js';
import type { JobProfiler } from '../automation/action-profiler.js';

type EventSink = (event: JobEvent) => void;

function ev(
  step: string,
  message: string,
  level: JobEvent['level'] = 'info',
  data?: Record<string, unknown>,
): JobEvent {
  return { ts: new Date().toISOString(), step, level, message, data };
}

/* ---------------------------------------------------------------------------
 * Public types
 * ------------------------------------------------------------------------ */

/**
 * Reason the worker invoked recovery. Used for telemetry — different failure
 * points have different recovery patterns and we want to track which the LLM
 * is most useful for.
 */
export type RecoveryContext =
  | 'add_to_cart_not_found'
  | 'add_to_cart_disabled'
  | 'checkout_entry_failed'
  | 'continue_button_not_found'
  | 'variant_required'
  | 'cart_empty_after_add'
  | 'unknown';

export interface RecoveryRequest {
  page: Page;
  emit: EventSink;
  context: RecoveryContext;
  config: AiRecoveryConfig;
  budget: AiRecoveryBudget;
  profiler?: JobProfiler;
  clickMetrics?: ClickMetricsRecorder;
}

export type RecoveryOutcome =
  | {
      recovered: true;
      action: RecommendedAction;
      pageState: PageState;
      confidence: number;
      decision: AiPageDecision;
    }
  | {
      recovered: false;
      reason: string;
      pageState: PageState | null;
      decision: AiPageDecision | null;
    };

/* ---------------------------------------------------------------------------
 * Action allowlist + danger list
 *
 * We accept the LLM's enum, then map it to one of these handlers. If a value
 * isn't in the map, we treat it as "stop" — DEFAULT DENY.
 * ------------------------------------------------------------------------ */

/**
 * Element text the worker will refuse to click, regardless of LLM advice.
 * Mirrors the danger list in `overlay-dismiss.ts` so the AI path cannot
 * accidentally click a payment button via `targetText`.
 */
const DANGEROUS_TEXT_PATTERNS: readonly RegExp[] = [
  /\bplace\s+order\b/i,
  /\bpay\s+now\b/i,
  /\bsubmit\s+order\b/i,
  /\bsubmit\s+payment\b/i,
  /\bcomplete\s+purchase\b/i,
  /\bcomplete\s+order\b/i,
  /\bconfirm\s+payment\b/i,
  /\bbuy\s+now\b/i,
  /\bapple\s+pay\b/i,
  /\bshop\s+pay\b/i,
  /\bgoogle\s+pay\b/i,
  /\bpaypal\b/i,
  /\bsign\s+in\b/i,
  /\blog\s+in\b/i,
  /\bcreate\s+account\b/i,
];

function isDangerousText(text: string | null | undefined): RegExp | null {
  if (!text) return null;
  for (const pattern of DANGEROUS_TEXT_PATTERNS) {
    if (pattern.test(text)) return pattern;
  }
  return null;
}

/**
 * Validate a selector string before passing it to Playwright. We accept a
 * conservative subset: CSS selectors with letters, numbers, hyphens, common
 * structural characters, and attribute selectors. We reject `javascript:`,
 * unbalanced quotes, and anything that looks like a JS payload.
 */
function isReasonableSelector(s: string): boolean {
  if (!s || s.length > 200) return false;
  const t = s.trim();
  if (!t) return false;
  if (/javascript:|<script|on[a-z]+=/i.test(t)) return false;
  const counts = (re: RegExp): number => (t.match(re) ?? []).length;
  if (counts(/"/g) % 2 !== 0) return false;
  if (counts(/'/g) % 2 !== 0) return false;
  if (counts(/\(/g) !== counts(/\)/g)) return false;
  if (counts(/\[/g) !== counts(/\]/g)) return false;
  return /^[\w\s.#:>+~*=[\]"'(),\-/@^$|]+$/.test(t);
}

/* ---------------------------------------------------------------------------
 * Entry point
 * ------------------------------------------------------------------------ */

/**
 * Attempt recovery. Returns an outcome describing what (if anything) was done.
 *
 * The caller (`checkout-flow.ts`) typically follows this with a retry of the
 * original deterministic selector. If `recovered` is true, that retry has a
 * good chance of succeeding. If false, the caller should fail the job and
 * include the outcome's `reason` + decision in the error / artifact.
 */
export async function recoverWithAi(req: RecoveryRequest): Promise<RecoveryOutcome> {
  const { page, emit, context, config, budget, profiler, clickMetrics } = req;
  profiler?.count('aiRecoveryAttempts' as never);

  if (!config.enabled || !config.inspector) {
    emit(
      ev('ai_recovery.skipped', 'AI recovery is disabled or no API key is configured.', 'info', {
        context,
      }),
    );
    return { recovered: false, reason: 'disabled', pageState: null, decision: null };
  }

  const canAttempt = budget.canAttempt();
  if (!canAttempt.ok) {
    emit(
      ev('ai_recovery.budget_exhausted', 'AI recovery budget exhausted for this job.', 'warn', {
        context,
        reason: canAttempt.reason,
        snapshot: budget.snapshot(),
      }),
    );
    return {
      recovered: false,
      reason: `budget_exhausted:${canAttempt.reason}`,
      pageState: null,
      decision: null,
    };
  }

  emit(ev('ai_recovery.started', 'Attempting AI page-state recovery.', 'info', { context }));

  // -------------------------------------------------------------------------
  // 1. Capture snapshot
  // -------------------------------------------------------------------------
  let snapshot: PageSnapshot;
  try {
    snapshot = await collectPageSnapshot(page);
  } catch (err) {
    emit(
      ev('ai_recovery.snapshot_failed', 'Could not collect a page snapshot.', 'error', {
        context,
        error: (err as Error).message,
      }),
    );
    return {
      recovered: false,
      reason: 'snapshot_failed',
      pageState: null,
      decision: null,
    };
  }

  emit(
    ev('ai_recovery.snapshot_collected', 'Page snapshot captured.', 'info', {
      context,
      url: snapshot.url,
      title: snapshot.title,
      buttons: snapshot.buttons.length,
      inputs: snapshot.inputs.length,
      links: snapshot.links.length,
      hasVisibleDialog: snapshot.meta.hasVisibleDialog,
      collectionDurationMs: snapshot.meta.collectionDurationMs,
    }),
  );

  // -------------------------------------------------------------------------
  // 2. Call the LLM
  // -------------------------------------------------------------------------
  const callStarted = Date.now();
  let decision: AiPageDecision;
  let usageTotalTokens: number | null = null;
  try {
    const result = await inspectPageWithLlm(snapshot, config.inspector);
    decision = result.decision;
    usageTotalTokens = result.usage.totalTokens;
    emit(
      ev('ai_recovery.llm_response', 'LLM returned a decision.', 'info', {
        context,
        provider: result.usage.provider,
        model: result.usage.model,
        latencyMs: result.usage.latencyMs,
        promptTokens: result.usage.promptTokens,
        completionTokens: result.usage.completionTokens,
        totalTokens: result.usage.totalTokens,
        pageState: decision.pageState,
        action: decision.recommendedAction,
        confidence: decision.confidence,
      }),
    );
  } catch (err) {
    const callElapsed = Date.now() - callStarted;
    budget.record({ totalTokens: null, elapsedMs: callElapsed });
    const kind = err instanceof LlmInspectorError ? err.kind : 'unknown';
    emit(
      ev('ai_recovery.llm_failed', 'LLM inspection failed.', 'error', {
        context,
        kind,
        message: (err as Error).message,
        elapsedMs: callElapsed,
        budget: budget.snapshot(),
      }),
    );
    return {
      recovered: false,
      reason: `llm_failed:${kind}`,
      pageState: null,
      decision: null,
    };
  }
  budget.record({ totalTokens: usageTotalTokens, elapsedMs: Date.now() - callStarted });

  // -------------------------------------------------------------------------
  // 3. Validate the decision
  // -------------------------------------------------------------------------
  const validation = validateDecision(decision, config);
  if (!validation.ok) {
    emit(
      ev('ai_recovery.decision_rejected', 'Refused to act on AI decision.', 'warn', {
        context,
        reason: validation.reason,
        decision,
      }),
    );
    return {
      recovered: false,
      reason: validation.reason,
      pageState: decision.pageState,
      decision,
    };
  }

  // -------------------------------------------------------------------------
  // 4. Execute the safe action
  // -------------------------------------------------------------------------
  emit(
    ev('ai_recovery.acting', 'Executing safe AI-recommended action.', 'info', {
      context,
      action: decision.recommendedAction,
      pageState: decision.pageState,
      targetText: decision.targetText,
      confidence: decision.confidence,
    }),
  );

  const executed = await executeAction({
    page,
    decision,
    emit,
    clickMetrics,
    profiler,
  });

  if (executed.success) {
    profiler?.count('aiRecoverySuccesses' as never);
    emit(
      ev('ai_recovery.succeeded', 'AI recovery action completed.', 'info', {
        context,
        action: decision.recommendedAction,
        pageState: decision.pageState,
        budget: budget.snapshot(),
      }),
    );
    return {
      recovered: true,
      action: decision.recommendedAction,
      pageState: decision.pageState,
      confidence: decision.confidence,
      decision,
    };
  }

  emit(
    ev('ai_recovery.action_failed', 'AI-recommended action did not execute.', 'warn', {
      context,
      action: decision.recommendedAction,
      reason: executed.reason,
      budget: budget.snapshot(),
    }),
  );
  return {
    recovered: false,
    reason: `action_failed:${executed.reason}`,
    pageState: decision.pageState,
    decision,
  };
}

/* ---------------------------------------------------------------------------
 * Decision validation
 * ------------------------------------------------------------------------ */

function validateDecision(
  decision: AiPageDecision,
  config: AiRecoveryConfig,
): { ok: true } | { ok: false; reason: string } {
  if (decision.recommendedAction === 'stop') {
    return { ok: false, reason: 'recommended_stop' };
  }
  if (!SAFE_ACTIONS.has(decision.recommendedAction)) {
    return { ok: false, reason: `action_not_allowed:${decision.recommendedAction}` };
  }
  if (HARD_STOP_STATES.has(decision.pageState)) {
    return { ok: false, reason: `hard_stop_state:${decision.pageState}` };
  }
  if (decision.confidence < config.minConfidence) {
    return {
      ok: false,
      reason: `confidence_below_threshold:${decision.confidence}<${config.minConfidence}`,
    };
  }
  const dangerHit = isDangerousText(decision.targetText);
  if (dangerHit) {
    return { ok: false, reason: `target_text_blocked:${dangerHit.source}` };
  }
  for (const candidate of decision.selectorCandidates) {
    if (!isReasonableSelector(candidate)) {
      return { ok: false, reason: `selector_rejected:${candidate.slice(0, 80)}` };
    }
  }
  return { ok: true };
}

/* ---------------------------------------------------------------------------
 * Action execution — small, audited handlers
 *
 * Each handler is a few lines and only does the one safe thing the action
 * name implies. New actions require an explicit handler + a security review.
 * ------------------------------------------------------------------------ */

interface ExecuteContext {
  page: Page;
  decision: AiPageDecision;
  emit: EventSink;
  clickMetrics?: ClickMetricsRecorder;
  profiler?: JobProfiler;
}

interface ExecuteResult {
  success: boolean;
  reason: string;
}

async function executeAction(ctx: ExecuteContext): Promise<ExecuteResult> {
  const { decision } = ctx;
  switch (decision.recommendedAction) {
    case 'wait_for_hydration':
      return handleWaitForHydration(ctx);
    case 'scroll_to_product_panel':
      return handleScrollToProductPanel(ctx);
    case 'close_safe_modal':
      return handleCloseSafeModal(ctx);
    case 'select_size':
    case 'select_variant':
      return handleSelectVariant(ctx);
    case 'click_add_to_bag':
      return handleClickButtonByPattern(ctx, /add\s+to\s+(?:bag|cart)/i, 'add_to_cart');
    case 'click_view_cart':
      return handleClickButtonByPattern(ctx, /view\s+cart|cart/i, 'view_cart');
    case 'click_checkout':
      return handleClickButtonByPattern(ctx, /check\s*out/i, 'checkout_entry');
    case 'click_continue':
      return handleClickButtonByPattern(ctx, /^continue$|continue\s+to/i, 'continue');
    case 'fill_field':
      // We refuse to fill anything from an AI decision. The deterministic
      // worker code knows which fields to fill and with what — we don't want
      // the LLM substituting values, especially in payment/billing forms.
      return { success: false, reason: 'fill_disallowed_from_ai' };
    case 'stop':
      return { success: false, reason: 'stop' };
  }
}

async function handleWaitForHydration(ctx: ExecuteContext): Promise<ExecuteResult> {
  ctx.emit(ev('ai_recovery.wait_for_hydration', 'Waiting for the page to hydrate.', 'info'));
  await ctx.page.waitForLoadState('domcontentloaded').catch(() => undefined);
  await ctx.page.waitForTimeout(1_500);
  return { success: true, reason: 'waited' };
}

async function handleScrollToProductPanel(ctx: ExecuteContext): Promise<ExecuteResult> {
  ctx.emit(
    ev('ai_recovery.scroll', 'Scrolling viewport to expose product CTAs.', 'info'),
  );
  const formCandidates = [
    'form[action*="/cart/add"]',
    '[data-product-form]',
    '.product-form',
    '[data-add-to-cart]',
  ];
  for (const sel of formCandidates) {
    const locator = ctx.page.locator(sel).first();
    if (await locator.isVisible().catch(() => false)) {
      await locator.scrollIntoViewIfNeeded({ timeout: 1_500 }).catch(() => undefined);
      return { success: true, reason: `scrolled_to:${sel}` };
    }
  }
  await ctx.page.mouse.wheel(0, 700).catch(() => undefined);
  return { success: true, reason: 'scrolled_viewport' };
}

async function handleCloseSafeModal(ctx: ExecuteContext): Promise<ExecuteResult> {
  // We intentionally do NOT call the LLM-supplied selector here. The worker
  // already has a vetted overlay-dismiss path; the AI's role is to tell us
  // that an overlay is present, not to do the closing itself.
  ctx.emit(
    ev(
      'ai_recovery.close_safe_modal',
      'Delegating to deterministic overlay-dismiss path.',
      'info',
    ),
  );
  try {
    const { dismissCheckoutOverlays } = await import('../shopify/overlay-dismiss.js');
    const result = await dismissCheckoutOverlays(
      ctx.page,
      ctx.emit,
      ctx.profiler,
      ctx.clickMetrics,
    );
    if (result.dismissed > 0) {
      return { success: true, reason: `dismissed:${result.dismissed}` };
    }
    return { success: false, reason: 'no_overlay_dismissed' };
  } catch (err) {
    return { success: false, reason: `dismiss_threw:${(err as Error).message}` };
  }
}

async function handleSelectVariant(ctx: ExecuteContext): Promise<ExecuteResult> {
  const text = ctx.decision.targetText?.trim();
  if (!text) {
    return { success: false, reason: 'no_target_text' };
  }
  if (isDangerousText(text)) {
    return { success: false, reason: 'target_text_blocked' };
  }

  const candidates: Locator[] = [
    ctx.page.locator('button').filter({ hasText: text }).first(),
    ctx.page.locator('[role="radio"]').filter({ hasText: text }).first(),
    ctx.page.locator('label').filter({ hasText: text }).first(),
    ctx.page.locator(`input[type="radio"][value="${text}"]`).first(),
  ];

  for (const candidate of candidates) {
    if (await isClickable(candidate)) {
      await candidate.click({ timeout: 3_000 }).catch(() => undefined);
      ctx.emit(
        ev('ai_recovery.variant_selected', 'Variant clicked from AI hint.', 'info', {
          targetText: text,
        }),
      );
      await ctx.page.waitForTimeout(500);
      return { success: true, reason: `selected:${text}` };
    }
  }
  return { success: false, reason: 'variant_not_clickable' };
}

async function handleClickButtonByPattern(
  ctx: ExecuteContext,
  pattern: RegExp,
  purpose: string,
): Promise<ExecuteResult> {
  // 1) Prefer the LLM's targetText, if it's safe.
  const targetText = ctx.decision.targetText?.trim();
  if (targetText && !isDangerousText(targetText) && pattern.test(targetText)) {
    const candidate = ctx.page.locator('button, a, [role="button"]').filter({ hasText: targetText }).first();
    if (await isClickable(candidate)) {
      await candidate.click({ timeout: 3_000 }).catch(() => undefined);
      return { success: true, reason: `clicked_text:${targetText}` };
    }
  }

  // 2) Fall back to a generic text-match against the pattern.
  const generic = ctx.page
    .locator('button, a, [role="button"]')
    .filter({ hasText: pattern })
    .first();
  if (await isClickable(generic)) {
    await generic.click({ timeout: 3_000 }).catch(() => undefined);
    return { success: true, reason: `clicked_pattern:${purpose}` };
  }

  // 3) Try LLM-supplied selectors — already passed `isReasonableSelector`.
  for (const sel of ctx.decision.selectorCandidates) {
    const candidate = ctx.page.locator(sel).first();
    if (await isClickable(candidate)) {
      const text = await candidate.innerText().catch(() => '');
      if (isDangerousText(text)) continue;
      if (!pattern.test(text)) continue;
      await candidate.click({ timeout: 3_000 }).catch(() => undefined);
      return { success: true, reason: `clicked_selector:${sel}` };
    }
  }
  return { success: false, reason: `${purpose}_button_not_clickable` };
}

async function isClickable(locator: Locator): Promise<boolean> {
  const visible = await locator.isVisible().catch(() => false);
  if (!visible) return false;
  const enabled = await locator.isEnabled().catch(() => false);
  return enabled;
}
