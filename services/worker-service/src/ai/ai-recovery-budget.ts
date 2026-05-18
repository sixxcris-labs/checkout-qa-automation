/**
 * ai-recovery-budget.ts — per-job AI recovery budget.
 *
 * One instance per `runJob` invocation. Tracks:
 *   - attempts: how many times we've called the LLM in this job
 *   - tokens: total prompt+completion tokens spent (when the provider reports them)
 *   - elapsed: wall-clock time we've burned on recovery work
 *
 * The runner asks `canAttempt()` before each call and `record()` after. When the
 * budget is exhausted, `canAttempt()` returns false and we fail with a clear
 * "budget_exhausted" reason instead of silently retrying forever.
 */
export interface BudgetSnapshot {
  attempts: number;
  totalTokens: number;
  elapsedMs: number;
  exhausted: boolean;
  reason: string | null;
}

export interface BudgetLimits {
  maxAttempts: number;
  /** Max total tokens across all calls in this job. 0 = unlimited. */
  maxTotalTokens?: number;
  /** Max wall-clock ms spent on AI recovery across this job. 0 = unlimited. */
  maxElapsedMs?: number;
}

export class AiRecoveryBudget {
  private attempts = 0;
  private totalTokens = 0;
  private elapsedMs = 0;

  constructor(private readonly limits: BudgetLimits) {}

  /** Whether a new call is permitted. */
  canAttempt(): { ok: true } | { ok: false; reason: string } {
    if (this.attempts >= this.limits.maxAttempts) {
      return { ok: false, reason: `max_attempts_reached:${this.limits.maxAttempts}` };
    }
    if (
      this.limits.maxTotalTokens &&
      this.limits.maxTotalTokens > 0 &&
      this.totalTokens >= this.limits.maxTotalTokens
    ) {
      return { ok: false, reason: `max_tokens_reached:${this.limits.maxTotalTokens}` };
    }
    if (
      this.limits.maxElapsedMs &&
      this.limits.maxElapsedMs > 0 &&
      this.elapsedMs >= this.limits.maxElapsedMs
    ) {
      return { ok: false, reason: `max_elapsed_reached:${this.limits.maxElapsedMs}ms` };
    }
    return { ok: true };
  }

  /** Record one call's worth of spend. Always increments `attempts` by 1. */
  record(spend: { totalTokens: number | null; elapsedMs: number }): void {
    this.attempts += 1;
    if (typeof spend.totalTokens === 'number' && Number.isFinite(spend.totalTokens)) {
      this.totalTokens += spend.totalTokens;
    }
    this.elapsedMs += spend.elapsedMs;
  }

  snapshot(): BudgetSnapshot {
    const can = this.canAttempt();
    return {
      attempts: this.attempts,
      totalTokens: this.totalTokens,
      elapsedMs: this.elapsedMs,
      exhausted: !can.ok && this.attempts > 0,
      reason: can.ok ? null : can.reason,
    };
  }
}
