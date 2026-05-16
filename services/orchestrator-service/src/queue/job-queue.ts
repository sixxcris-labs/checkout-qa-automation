/**
 * Job queue — MVP implementation over a Redis list.
 *
 * Producer (orchestrator):  LPUSH checkout-qa:jobs <message>
 * Consumer (worker):        BRPOPLPUSH checkout-qa:jobs <processing-list> — see worker-service.
 *
 * The "reliable queue" pattern (BRPOPLPUSH into a per-worker processing list)
 * means a job isn't lost if a worker crashes mid-run: a reaper can move stale
 * entries back. The worker-service skeleton documents the consumer side.
 *
 * TRADE-OFF: a raw Redis list is intentionally minimal. It gives us FIFO + atomic
 * pop, nothing else. When you need delayed jobs, exponential backoff, priorities,
 * rate limiting, and a UI, migrate to BullMQ (still Redis) or RabbitMQ. The
 * `QueuedJobMessage` contract stays the same, so only this file changes.
 */
import type { QueuedJobMessage, JobType } from '@checkout-qa/shared';
import { JOB_QUEUE_NAME } from '@checkout-qa/shared';
import { redis } from '../lib/redis.js';
import { logger } from '../lib/logger.js';

export const jobQueue = {
  /**
   * Enqueue a job for workers to pick up.
   * Called by the orchestrator immediately after the job row is created.
   */
  async enqueue(params: {
    jobId: string;
    correlationId: string;
    type: JobType;
    attempt?: number;
  }): Promise<void> {
    const message: QueuedJobMessage = {
      jobId: params.jobId,
      correlationId: params.correlationId,
      type: params.type,
      enqueuedAt: new Date().toISOString(),
      attempt: params.attempt ?? 0,
    };
    await redis.lpush(JOB_QUEUE_NAME, JSON.stringify(message));
    logger.info(
      { jobId: params.jobId, correlationId: params.correlationId },
      'Job enqueued',
    );
  },

  /** Current queue depth — exposed on /healthz and useful for autoscaling. */
  async depth(): Promise<number> {
    return redis.llen(JOB_QUEUE_NAME);
  },
};
