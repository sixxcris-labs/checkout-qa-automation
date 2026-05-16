/**
 * consumer.ts — pulls jobs off the Redis queue and hands them to the runner.
 *
 * Uses the "reliable queue" pattern: BRPOPLPUSH atomically moves a job from the
 * main queue onto a per-worker processing list, so an in-flight job is not lost
 * if the worker crashes. On clean completion the entry is removed from the
 * processing list. A future reaper process can re-queue anything left stranded
 * in a processing list by a dead worker.
 *
 * Concurrency: the worker runs up to WORKER_CONCURRENCY jobs at once. Each job
 * gets its own browser context, so they are fully isolated.
 *
 * TRADE-OFF: this hand-rolled consumer is deliberately small. When you outgrow
 * it (retry/backoff, delayed jobs, priorities, visibility timeouts, a UI),
 * adopt BullMQ — the QueuedJobMessage contract is unchanged, so only this file
 * and the orchestrator's job-queue.ts need to change.
 */
import { Redis } from 'ioredis';
import type { QueuedJobMessage } from '@checkout-qa/shared';
import { JOB_QUEUE_NAME } from '@checkout-qa/shared';
import { config } from './lib/config.js';
import { logger } from './lib/logger.js';
import { runJob } from './automation/runner.js';

/** Per-worker processing list — holds jobs this worker has claimed. */
const PROCESSING_LIST = `${JOB_QUEUE_NAME}:processing:${config.workerId}`;

export class QueueConsumer {
  private running = false;
  private activeCount = 0;
  // A dedicated blocking connection — BRPOPLPUSH blocks the connection, so it
  // must not be shared with anything else.
  private readonly blockingRedis: Redis;
  private readonly redis: Redis;

  constructor() {
    this.blockingRedis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
    this.redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 3 });
  }

  /** Start consuming. Resolves only when stop() is called. */
  async start(): Promise<void> {
    this.running = true;
    logger.info(
      { concurrency: config.WORKER_CONCURRENCY, queue: JOB_QUEUE_NAME },
      'Queue consumer started',
    );

    // Recover any jobs left in this worker's processing list from a previous
    // crashed run, pushing them back to the main queue.
    await this.recoverOrphans();

    // Run `concurrency` parallel consume loops.
    const loops: Promise<void>[] = [];
    for (let i = 0; i < config.WORKER_CONCURRENCY; i++) {
      loops.push(this.consumeLoop(i));
    }
    await Promise.all(loops);
  }

  /** Stop consuming after in-flight jobs finish. */
  async stop(): Promise<void> {
    logger.info('Queue consumer stopping — waiting for in-flight jobs ...');
    this.running = false;
    // Give blocking BRPOPLPUSH calls a moment to time out, then disconnect.
    await new Promise((r) => setTimeout(r, 1_500));
    this.blockingRedis.disconnect();
    await this.redis.quit().catch(() => undefined);
  }

  /** One consume loop. Blocks for a job, runs it, repeats. */
  private async consumeLoop(slot: number): Promise<void> {
    const log = logger.child({ slot });
    while (this.running) {
      let raw: string | null = null;
      try {
        // Block up to 5s waiting for a job. Returns null on timeout, which lets
        // us re-check `this.running` for a clean shutdown.
        raw = await this.blockingRedis.brpoplpush(JOB_QUEUE_NAME, PROCESSING_LIST, 5);
      } catch (err) {
        if (!this.running) break;
        log.error({ err }, 'Error reading from queue — backing off 1s');
        await new Promise((r) => setTimeout(r, 1_000));
        continue;
      }

      if (!raw) continue; // timeout, no job — loop and re-check running flag.

      this.activeCount++;
      let message: QueuedJobMessage | null = null;
      try {
        message = JSON.parse(raw) as QueuedJobMessage;
        log.info({ jobId: message.jobId }, 'Picked up job');
        await runJob(message);
      } catch (err) {
        log.error({ err, raw }, 'Job execution threw — see job status for details');
      } finally {
        // Remove this job from the processing list — it is done (success or
        // failure; the runner already reported the status to the orchestrator).
        await this.redis.lrem(PROCESSING_LIST, 1, raw).catch(() => undefined);
        this.activeCount--;
      }
    }
    log.info('Consume loop exited');
  }

  /** Push any stranded jobs from this worker's processing list back to the queue. */
  private async recoverOrphans(): Promise<void> {
    const orphans = await this.redis.lrange(PROCESSING_LIST, 0, -1);
    if (orphans.length === 0) return;
    logger.warn({ count: orphans.length }, 'Recovering orphaned jobs from previous run');
    for (const raw of orphans) {
      await this.redis.lpush(JOB_QUEUE_NAME, raw);
      await this.redis.lrem(PROCESSING_LIST, 1, raw);
    }
  }

  get inFlight(): number {
    return this.activeCount;
  }
}
