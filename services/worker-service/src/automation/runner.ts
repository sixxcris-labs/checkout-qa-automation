/**
 * runner.ts — runs a single job end to end.
 *
 * Responsibilities:
 *   - mark the job `running`
 *   - open an isolated browser context + artifact directory
 *   - drive the Shopify checkout flow
 *   - enforce the per-job hard timeout
 *   - poll for a cancellation request between checkpoints
 *   - apply the HUMAN-IN-THE-LOOP GUARDRAIL at the review page
 *   - report the final status + events + artifacts to the orchestrator
 *
 * Behavior at the review / payment step:
 *
 *   `paymentMode === 'test_simulation'` with a sandbox `testPaymentProfile`
 *   means the worker fills the payment fields, waits for the final payment
 *   button to appear, and stops before clicking it. Those jobs are marked
 *   `success`.
 *
 *   Non-simulation jobs still stop at the review page and park as
 *   `awaiting_approval`.
 *
 * See docs/GUARDRAILS.md for the full rules.
 */
import type { CheckoutJobInput, JobEvent, QueuedJobMessage } from '@checkout-qa/shared';
import { checkoutJobInputSchema, shouldSimulateFullCheckout } from '@checkout-qa/shared';
import { config } from '../lib/config.js';
import { logger } from '../lib/logger.js';
import { orchestratorClient } from '../lib/orchestrator-client.js';
import { openJobBrowser } from './browser.js';
import { resolveHeadedDecision } from './headed-decision.js';
import {
  ArtifactCollector,
  artifactRoot,
  shouldCaptureScreenshots,
} from './artifacts.js';
import {
  buildCheckoutRunMetrics,
  writeCheckoutRunMetrics,
} from '../analytics/run-metrics.js';
import { ClickMetricsRecorder } from '../analytics/click-metrics.js';
import {
  runShopifyCheckoutFlow,
  FlowAbort,
  type CancellationToken,
} from '../shopify/checkout-flow.js';
import { resolveProfile } from './interaction-profile.js';
import { JobProfiler } from './action-profiler.js';

/** Collects events during a run so they can be reported in batches. */
class EventBuffer {
  private readonly events: JobEvent[] = [];
  /** Optional sink that mirrors every event to disk (the debug log). */
  private sink: ((event: JobEvent) => void) | undefined;
  /** Events buffered before a sink was attached; flushed on attach. */
  private readonly pending: JobEvent[] = [];

  push = (event: JobEvent): void => {
    this.events.push(event);
    if (this.sink) {
      try {
        this.sink(event);
      } catch (err) {
        logger.warn({ err, step: event.step }, 'Debug log sink failed to write event.');
      }
    } else {
      this.pending.push(event);
    }
    logger.debug({ step: event.step, level: event.level }, event.message);
  };

  /** Attach a sink. Flushes any events emitted before init() finished. */
  attachSink(sink: (event: JobEvent) => void): void {
    this.sink = sink;
    for (const event of this.pending) {
      try {
        sink(event);
      } catch (err) {
        logger.warn({ err, step: event.step }, 'Debug log sink failed to flush event.');
      }
    }
    this.pending.length = 0;
  }

  drain(): JobEvent[] {
    return this.events.splice(0, this.events.length);
  }

  snapshot(): JobEvent[] {
    return [...this.events];
  }
}

/** Wrap a promise with a hard timeout. */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms}ms timeout`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer)) as Promise<T>;
}

/**
 * Run one job. Always reports a terminal-ish status to the orchestrator
 * (`success`, `failed`, `cancelled`, or `awaiting_approval`) — even on crash.
 */
export async function runJob(message: QueuedJobMessage): Promise<void> {
  const { jobId, correlationId } = message;
  const log = logger.child({ jobId, correlationId });
  const buffer = new EventBuffer();
  const cancellation: CancellationToken = { cancelled: false };
  buffer.push({
    ts: new Date().toISOString(),
    step: 'artifact.root_resolved',
    level: 'info',
    message: 'Artifact directory resolved to repo-root artifacts folder.',
    data: { artifactRoot },
  });

  // Fetch the job to read its input + check it wasn't cancelled while queued.
  const job = await orchestratorClient.getJob(jobId, correlationId);
  if (!job) {
    log.error('Job not found in orchestrator — dropping message.');
    return;
  }
  if (job.status === 'cancelled') {
    log.info('Job was cancelled while queued — nothing to do.');
    return;
  }
  if (job.type !== 'checkout_qa') {
    // The skeleton only implements checkout_qa. fingerprint_qa is a stub.
    await orchestratorClient.reportUpdate(jobId, correlationId, {
      status: 'failed',
      error: `Worker does not implement job type "${job.type}" yet.`,
      events: [
        {
          ts: new Date().toISOString(),
          step: 'job.unsupported',
          level: 'error',
          message: `Job type "${job.type}" is not implemented in this worker.`,
        },
      ],
    });
    return;
  }

  // Validate the stored input again at the edge of the worker (defence in depth).
  const parsed = checkoutJobInputSchema.safeParse(job.input);
  if (!parsed.success) {
    await orchestratorClient.reportUpdate(jobId, correlationId, {
      status: 'failed',
      error: 'Stored job input failed validation.',
      events: [
        {
          ts: new Date().toISOString(),
          step: 'job.invalid_input',
          level: 'error',
          message: 'Job input did not match the checkout schema.',
        },
      ],
    });
    return;
  }
  const input: CheckoutJobInput = parsed.data;

  // Mark running.
  await orchestratorClient.reportUpdate(jobId, correlationId, {
    status: 'running',
    events: [
      {
        ts: new Date().toISOString(),
        step: 'job.running',
        level: 'info',
        message: `Worker ${config.workerId} started the job.`,
      },
    ],
  });

  // Resolve the adaptive-interaction profile + open a profiler for this job.
  // debug-realistic is forced on live-view runs so what you watch on screen
  // matches what the worker records.
  const profile = resolveProfile({
    name: input.liveView ? 'debug-realistic' : config.INTERACTION_PROFILE,
    speedMultiplier: config.INTERACTION_SPEED_MULTIPLIER,
    typingCpm: config.INTERACTION_TYPING_CPM,
  });
  const profiler = new JobProfiler();
  const clickMetrics = new ClickMetricsRecorder(Date.now());
  let finalUpdate:
    | {
        status: 'success' | 'failed' | 'cancelled' | 'awaiting_approval';
        error: string | null;
      }
    | null = null;

  const artifacts = new ArtifactCollector(jobId);
  await artifacts.init();

  // Now that the artifact dir exists and the debug log stream is open, mirror
  // every event the buffer receives to disk. Any events buffered before this
  // point (e.g. `artifact.root_resolved`) are flushed by attachSink().
  buffer.attachSink((event) => artifacts.appendDebug(event));
  buffer.push({
    ts: new Date().toISOString(),
    step: 'debug.log_opened',
    level: 'info',
    message: 'Debug log opened — every event from here on is mirrored to debug.log / debug.jsonl.',
    data: { dir: artifacts.relDir },
  });
  buffer.push({
    ts: new Date().toISOString(),
    step: 'profile.resolved',
    level: 'info',
    message: `Adaptive-interaction profile resolved: ${profile.name}.`,
    data: {
      profile: profile.name,
      allowAdaptiveFallback: profile.allowAdaptiveFallback,
      alwaysAdaptive: profile.alwaysAdaptive,
      typingCpm: profile.typingCpm,
      fastActionTimeoutMs: profile.fastActionTimeoutMs,
    },
  });

  // ---- Artifact / live-view policy ------------------------------------
  const captureScreenshots = shouldCaptureScreenshots();
  const captureForbidden = false;
  const isLiveView = input.liveView === true;
  const visibleBrowserRequested = input.visibleBrowser === true;

  // Resolve the headed decision *before* launching so we can log it as a job
  // event (browser.ts logs it on the worker side too).
  const headedDecision = resolveHeadedDecision({
    workerHeadless: config.WORKER_HEADLESS,
    visibleBrowserRequested,
    isLiveView,
    liveViewHeaded: config.WORKER_LIVE_VIEW_HEADED,
  });

  buffer.push({
    ts: new Date().toISOString(),
    step: 'browser.visibility_decision',
    level: 'info',
    message: `Browser visibility resolved: headed=${headedDecision.headed} (${headedDecision.reason}).`,
    data: {
      WORKER_HEADLESS: config.WORKER_HEADLESS,
      WORKER_LIVE_VIEW_HEADED: config.WORKER_LIVE_VIEW_HEADED,
      isLiveView,
      visibleBrowserRequested,
      headed: headedDecision.headed,
      reason: headedDecision.reason,
    },
  });

  if (isLiveView) {
    buffer.push({
      ts: new Date().toISOString(),
      step: 'live_view.enabled',
      level: 'info',
      message: headedDecision.headed
        ? 'Live-view enabled in a visible Chromium window with full artifact capture.'
        : 'Live-view diagnostics enabled (headless — WORKER_HEADLESS=true and no visible-browser override).',
      data: {
        slowMoMs: config.WORKER_LIVE_VIEW_SLOWMO_MS,
        headed: headedDecision.headed,
      },
    });
  }

  // Slow-mo is only meaningful when there is a window to watch. Apply it for
  // any headed run (live-view OR explicit visible-browser toggle), since both
  // are operator-driven debugging scenarios.
  const slowMoMs = headedDecision.headed ? config.WORKER_LIVE_VIEW_SLOWMO_MS : undefined;

  // Open an isolated browser context. Trace + per-step screenshots are gated on
  // the policy above; on-failure capture happens regardless (in the catch).
  const jobBrowser = await openJobBrowser({
    tracePath: captureScreenshots && !captureForbidden ? artifacts.tracePath : undefined,
    isLiveView,
    visibleBrowserRequested,
    slowMoMs,
  });

  // Poll the orchestrator for a cancellation request while the flow runs.
  const cancelPoll = setInterval(async () => {
    const latest = await orchestratorClient.getJob(jobId, correlationId).catch(() => null);
    if (latest && latest.status === 'cancelled') {
      cancellation.cancelled = true;
    }
  }, 3_000);

  try {
    // Checkpoints are always captured, except for the explicit "never"
    // fallback which is now disabled in the worker path.
    const checkpoint = async (name: string): Promise<void> => {
      if (captureForbidden) return;
      if (!captureScreenshots) return;
      await artifacts.screenshot(jobBrowser.page, name, captureScreenshots);
    };

    profiler.mark('job.total');
    const result = await withTimeout(
      runShopifyCheckoutFlow({
        page: jobBrowser.page,
        input,
        emit: buffer.push,
        checkpoint,
        shouldCaptureScreenshots: captureScreenshots,
        cancellation,
        profile,
        profiler,
        clickMetrics,
      }),
      config.WORKER_JOB_TIMEOUT_MS,
      'checkout flow',
    );
    profiler.finish('job.total', true);
    profiler.setFinalStopReason(result.stoppedReason ?? null);

    // --- Decide the final status -----------------------------------------
    if (result.reachedReview) {
      if (shouldSimulateFullCheckout(input)) {
        finalUpdate = { status: 'success', error: null };
        log.info('Job succeeded — final payment screen reached with test payment filled.');
      } else {
        finalUpdate = { status: 'awaiting_approval', error: null };
        log.warn('Job parked as awaiting_approval at the review page.');
      }
    } else {
      // Flow finished but never reached a review page → QA failure.
      finalUpdate = {
        status: 'failed',
        error: result.stoppedReason ?? 'Did not reach the checkout review page.',
      };
      log.warn({ reason: result.stoppedReason }, 'Job failed — review page not reached.');
    }
  } catch (err) {
    // Expected early stop vs unexpected crash.
    const isAbort = err instanceof FlowAbort;
    const cancelled = isAbort && (err as FlowAbort).reason === 'cancelled';
    const status = cancelled ? 'cancelled' : 'failed';
    const messageText =
      err instanceof Error ? err.message : 'Unknown error during job execution.';
    profiler.finish('job.total', false);
    profiler.setFinalStopReason(messageText);

    // Capture a final screenshot for debugging if the page is still alive.
    if (captureScreenshots) {
      await artifacts.screenshot(jobBrowser.page, 'error-state', captureScreenshots).catch(() => undefined);
    }
    await artifacts.dumpHtml(jobBrowser.page, 'error-state').catch(() => undefined);

    finalUpdate = {
      status,
      error: cancelled ? null : messageText,
    };
    log[cancelled ? 'info' : 'error']({ err }, `Job ended: ${status}`);
  } finally {
    clearInterval(cancelPoll);
    await jobBrowser.close();

    // Emit the terminal status event and write centralized metrics before
    // closing the debug streams so the timeline and logs stay in sync.
    try {
      const terminalUpdate =
        finalUpdate ?? ({ status: 'failed', error: 'Missing final update.' } as const);
      const finalStatus =
        terminalUpdate.status === 'failed' || terminalUpdate.status === 'cancelled'
          ? 'failed'
          : 'successful';
      const failureReason =
        finalStatus === 'failed' ? terminalUpdate.error ?? 'Unknown failure.' : null;
      const terminalMessage =
        finalStatus === 'failed'
          ? `Failed: ${failureReason ?? 'Unknown failure.'}`
          : 'Successful';
      if (terminalUpdate.status === 'success' || terminalUpdate.status === 'failed') {
        buffer.push({
          ts: new Date().toISOString(),
          step: 'job.final_status',
          level: finalStatus === 'failed' ? 'error' : 'info',
          message: terminalMessage,
          data: {
            status: finalStatus,
            failureReason,
            target: input.target,
          },
        });
      }

      const profileMetrics = profiler.emitSummary(buffer.push);
      const profileSummary = {
        totalDurationMs: profileMetrics.totalDurationMs,
        perStep: profileMetrics.perStep,
        counters: profileMetrics.counters,
        finalStopReason: profileMetrics.finalStopReason ?? undefined,
      };
      const events = buffer.snapshot();
      const metrics = buildCheckoutRunMetrics({
        jobId,
        startedAt: job.createdAt ?? new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        storeUrl: input.storeUrl,
        productUrl: input.productUrl,
        events,
        target: input.target,
        status: finalStatus,
        failureReason,
        profileSummary,
        clicks: {
          summary: clickMetrics.getSummary(),
          timeline: clickMetrics.getTimeline(),
        },
      });
      const written = await writeCheckoutRunMetrics({
        artifactRoot,
        metrics,
      });
      buffer.push({
        ts: new Date().toISOString(),
        step: 'metrics.written',
        level: 'info',
        message: 'Centralized run metrics written.',
        data: {
          metricsJson: written.metricsJson,
          metricsCsv: written.metricsCsv,
          readinessScore: metrics.readinessScore,
          queueOrThrottleDetected: metrics.queueOrThrottleDetected,
          throttleUrlDetected: metrics.throttleUrlDetected,
        },
      });
    } catch (err) {
      log.warn({ err }, 'Failed to write centralized run metrics.');
    }

    if (finalUpdate) {
      const reportEvents = buffer.drain();
      await orchestratorClient.reportUpdate(jobId, correlationId, {
        status: finalUpdate.status,
        error: finalUpdate.error,
        artifacts: artifacts.toJobArtifacts(),
        events: reportEvents,
      });
    }

    // Flush + close the debug log streams. Done last so we capture any events
    // emitted by browser shutdown + the profile.summary above.
    await artifacts.finalize().catch((err) => {
      log.warn({ err }, 'Failed to finalize debug log streams.');
    });
  }
}
