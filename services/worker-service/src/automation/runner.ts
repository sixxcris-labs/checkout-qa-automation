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
 * GUARDRAIL — how the worker decides what to do at the review page:
 *
 *   target = 'reach_review'   → job ends `success` once the review page is
 *                               reached. The order is never placed.
 *
 *   target = 'await_approval' → job is parked as `awaiting_approval`. The worker
 *                               does NOT place the order here. A human must call
 *                               POST /v1/jobs/:id/approve. (Actually performing
 *                               the placement after approval is intentionally
 *                               left unimplemented in this skeleton — for the
 *                               QA MVP the job simply records that it reached
 *                               review and is awaiting a human. See
 *                               docs/GUARDRAILS.md before implementing more.)
 *
 * There is no code path in which the worker clicks "Place Order" on its own.
 */
import type { CheckoutJobInput, JobEvent, QueuedJobMessage } from '@checkout-qa/shared';
import { checkoutJobInputSchema } from '@checkout-qa/shared';
import { config } from '../lib/config.js';
import { logger } from '../lib/logger.js';
import { orchestratorClient } from '../lib/orchestrator-client.js';
import { openJobBrowser } from './browser.js';
import { ArtifactCollector } from './artifacts.js';
import {
  runShopifyCheckoutFlow,
  FlowAbort,
  type CancellationToken,
} from '../shopify/checkout-flow.js';

/** Collects events during a run so they can be reported in batches. */
class EventBuffer {
  private readonly events: JobEvent[] = [];
  push = (event: JobEvent): void => {
    this.events.push(event);
    logger.debug({ step: event.step, level: event.level }, event.message);
  };
  drain(): JobEvent[] {
    return this.events.splice(0, this.events.length);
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

  const artifacts = new ArtifactCollector(jobId);
  await artifacts.init();

  // Open an isolated browser context. Trace recording is on by default so failed
  // runs are debuggable; turn off for high-volume production if disk is a concern.
  const jobBrowser = await openJobBrowser({ tracePath: artifacts.tracePath });

  // Poll the orchestrator for a cancellation request while the flow runs.
  const cancelPoll = setInterval(async () => {
    const latest = await orchestratorClient.getJob(jobId, correlationId).catch(() => null);
    if (latest && latest.status === 'cancelled') {
      cancellation.cancelled = true;
    }
  }, 3_000);

  try {
    const checkpoint = async (name: string): Promise<void> => {
      await artifacts.screenshot(jobBrowser.page, name);
    };

    const result = await withTimeout(
      runShopifyCheckoutFlow({
        page: jobBrowser.page,
        input,
        emit: buffer.push,
        checkpoint,
        cancellation,
      }),
      config.WORKER_JOB_TIMEOUT_MS,
      'checkout flow',
    );

    // --- Decide the final status (the guardrail) -------------------------
    if (result.reachedReview) {
      if (input.target === 'await_approval') {
        // Park the job. The worker stops here. No order is placed.
        await orchestratorClient.reportUpdate(jobId, correlationId, {
          status: 'awaiting_approval',
          artifacts: artifacts.toJobArtifacts(),
          events: [
            ...buffer.drain(),
            {
              ts: new Date().toISOString(),
              step: 'job.awaiting_approval',
              level: 'warn',
              message:
                'Reached the final review page. Holding for explicit human approval. ' +
                'The worker will not place the order on its own.',
            },
          ],
        });
        log.warn('Job parked as awaiting_approval at the review page.');
      } else {
        // target = 'reach_review' — reaching review IS the success condition.
        await orchestratorClient.reportUpdate(jobId, correlationId, {
          status: 'success',
          artifacts: artifacts.toJobArtifacts(),
          events: [
            ...buffer.drain(),
            {
              ts: new Date().toISOString(),
              step: 'job.success',
              level: 'info',
              message:
                'Checkout QA passed: reached the final review page without placing an order.',
            },
          ],
        });
        log.info('Job succeeded — reached review page.');
      }
    } else {
      // Flow finished but never reached a review page → QA failure.
      await orchestratorClient.reportUpdate(jobId, correlationId, {
        status: 'failed',
        error: result.stoppedReason ?? 'Did not reach the checkout review page.',
        artifacts: artifacts.toJobArtifacts(),
        events: [
          ...buffer.drain(),
          {
            ts: new Date().toISOString(),
            step: 'job.failed',
            level: 'error',
            message: result.stoppedReason ?? 'Checkout QA did not reach the review page.',
          },
        ],
      });
      log.warn({ reason: result.stoppedReason }, 'Job failed — review page not reached.');
    }
  } catch (err) {
    // Expected early stop vs unexpected crash.
    const isAbort = err instanceof FlowAbort;
    const cancelled = isAbort && (err as FlowAbort).reason === 'cancelled';
    const status = cancelled ? 'cancelled' : 'failed';
    const messageText =
      err instanceof Error ? err.message : 'Unknown error during job execution.';

    // Capture a final screenshot for debugging if the page is still alive.
    await artifacts.screenshot(jobBrowser.page, 'error-state').catch(() => undefined);
    await artifacts.dumpHtml(jobBrowser.page, 'error-state').catch(() => undefined);

    await orchestratorClient.reportUpdate(jobId, correlationId, {
      status,
      error: cancelled ? null : messageText,
      artifacts: artifacts.toJobArtifacts(),
      events: [
        ...buffer.drain(),
        {
          ts: new Date().toISOString(),
          step: cancelled ? 'job.cancelled' : 'job.error',
          level: cancelled ? 'warn' : 'error',
          message: cancelled
            ? 'Job cancelled — stopped at a safe checkpoint.'
            : `Job failed: ${messageText}`,
        },
      ],
    });
    log[cancelled ? 'info' : 'error']({ err }, `Job ended: ${status}`);
  } finally {
    clearInterval(cancelPoll);
    await jobBrowser.close();
  }
}
