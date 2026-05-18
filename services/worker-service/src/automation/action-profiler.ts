/**
 * action-profiler.ts — per-job timing + counter collection.
 *
 * The profiler is a thin in-memory ledger: the runner calls `mark(step)` /
 * `finish(step)` around major flow stages, safe-action calls `count('...')`
 * to record fast vs. adaptive interactions, and at job end the runner calls
 * `snapshot()` to emit a `profile.summary` event for the runner.
 *
 * Counters (the metric names below) are typed so we get a compile-time error
 * if a caller fat-fingers one.
 */
import type { JobEvent } from '@checkout-qa/shared';

export type CounterName =
  | 'fastActions'
  | 'adaptiveRetries'
  | 'failedSelectors'
  | 'iframeInteractions'
  | 'pressSequentialFallbacks'
  | 'domFallbacks'
  | 'coveredElementRecoveries'
  | 'coveredElementRecoverySuccesses'
  | 'overlayDismissAttempts'
  | 'overlayDismissSuccesses'
  | 'addToCartReadyWaits'
  | 'checkoutHydrationRetries'
  | 'checkoutOverlayDismissals'
  | 'checkoutStateDetections'
  | 'checkoutUnknownStateCount'
  | 'checkoutFinalDetectionRetries';

type EventSink = (event: JobEvent) => void;

export interface StepTiming {
  step: string;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  ok: boolean;
}

export interface JobMetrics {
  totalDurationMs: number;
  perStep: StepTiming[];
  counters: Record<CounterName, number>;
  slowestStep: { step: string; durationMs: number } | null;
  finalStopReason: string | null;
}

export class JobProfiler {
  private readonly started = Date.now();
  private readonly open = new Map<string, number>();
  private readonly finished: StepTiming[] = [];
  private readonly counters: Record<CounterName, number> = {
    fastActions: 0,
    adaptiveRetries: 0,
    failedSelectors: 0,
    iframeInteractions: 0,
    pressSequentialFallbacks: 0,
    domFallbacks: 0,
    coveredElementRecoveries: 0,
    coveredElementRecoverySuccesses: 0,
    overlayDismissAttempts: 0,
    overlayDismissSuccesses: 0,
    addToCartReadyWaits: 0,
    checkoutHydrationRetries: 0,
    checkoutOverlayDismissals: 0,
    checkoutStateDetections: 0,
    checkoutUnknownStateCount: 0,
    checkoutFinalDetectionRetries: 0,
  };
  private finalStopReason: string | null = null;

  mark(step: string): void {
    // If the caller forgot to close a previous span with the same name, drop
    // the older one rather than overwrite — the new one wins.
    this.open.set(step, Date.now());
  }

  finish(step: string, ok = true): void {
    const startedAt = this.open.get(step);
    if (startedAt === undefined) return;
    this.open.delete(step);
    const finishedAt = Date.now();
    this.finished.push({
      step,
      startedAt,
      finishedAt,
      durationMs: finishedAt - startedAt,
      ok,
    });
  }

  /** Run `fn` inside a profiled span. Closes the span on success or failure. */
  async time<T>(step: string, fn: () => Promise<T>): Promise<T> {
    this.mark(step);
    try {
      const result = await fn();
      this.finish(step, true);
      return result;
    } catch (err) {
      this.finish(step, false);
      throw err;
    }
  }

  count(metric: CounterName, n = 1): void {
    this.counters[metric] += n;
  }

  setFinalStopReason(reason: string | null): void {
    this.finalStopReason = reason;
  }

  snapshot(): JobMetrics {
    // Close any spans the caller forgot — better than dropping them silently.
    const now = Date.now();
    for (const [step, startedAt] of this.open) {
      this.finished.push({
        step,
        startedAt,
        finishedAt: now,
        durationMs: now - startedAt,
        ok: false,
      });
    }
    this.open.clear();

    const slowestStep = this.finished.reduce<JobMetrics['slowestStep']>((slowest, t) => {
      if (!slowest || t.durationMs > slowest.durationMs) {
        return { step: t.step, durationMs: t.durationMs };
      }
      return slowest;
    }, null);

    return {
      totalDurationMs: now - this.started,
      perStep: [...this.finished],
      counters: { ...this.counters },
      slowestStep,
      finalStopReason: this.finalStopReason,
    };
  }

  /** Emit a single `profile.summary` JobEvent containing the snapshot. */
  emitSummary(sink: EventSink): JobMetrics {
    const metrics = this.snapshot();
    sink({
      ts: new Date().toISOString(),
      step: 'profile.summary',
      level: 'info',
      message: `Profile summary — ${metrics.totalDurationMs}ms total, slowest: ${metrics.slowestStep?.step ?? 'n/a'}`,
      data: { ...metrics },
    });
    return metrics;
  }
}
