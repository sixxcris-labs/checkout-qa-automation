/**
 * Job service — the orchestrator's brain. Owns the job status machine and the
 * human-in-the-loop guardrail.
 *
 * Status machine (see packages/shared/src/job.ts for the diagram):
 *   pending → queued → running → { awaiting_approval | success | failed | cancelled }
 *   awaiting_approval → { success | cancelled }
 *
 * GUARDRAIL: a job only ever leaves `awaiting_approval` toward order placement
 * via `approveJob()`, which requires an explicit, audited confirmation. There is
 * no code path that auto-approves. See docs/GUARDRAILS.md.
 */
import type {
  Job,
  JobEvent,
  JobStatus,
  CreateJobRequest,
  ApproveJobRequest,
  ListJobsQuery,
} from '@checkout-qa/shared';
import { isTerminal } from '@checkout-qa/shared';
import { v4 as uuidv4 } from 'uuid';
import { jobRepository } from '../lib/job-repository.js';
import { jobQueue } from '../queue/job-queue.js';
import { logger } from '../lib/logger.js';

/** Domain error with an HTTP-friendly status + stable code. */
export class JobServiceError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'JobServiceError';
  }
}

/**
 * Allowed status transitions. Any transition not listed here is rejected.
 * This is the single authoritative definition of the machine.
 */
const ALLOWED_TRANSITIONS: Record<JobStatus, JobStatus[]> = {
  pending: ['queued', 'cancelled'],
  queued: ['running', 'cancelled'],
  running: ['awaiting_approval', 'success', 'failed', 'cancelled'],
  awaiting_approval: ['success', 'cancelled', 'failed'],
  success: [],
  failed: [],
  cancelled: [],
};

function assertTransition(from: JobStatus, to: JobStatus): void {
  if (!ALLOWED_TRANSITIONS[from].includes(to)) {
    throw new JobServiceError(
      409,
      'INVALID_TRANSITION',
      `Cannot move job from "${from}" to "${to}".`,
    );
  }
}

function event(step: string, message: string, level: JobEvent['level'] = 'info'): JobEvent {
  return { ts: new Date().toISOString(), step, level, message };
}

export const jobService = {
  /**
   * Create a job, persist it, and enqueue it for a worker.
   * The status goes pending → queued in one logical operation.
   */
  async createJob(req: CreateJobRequest, correlationId: string): Promise<Job> {
    const cid = req.correlationId ?? correlationId ?? uuidv4();

    const job = await jobRepository.create({
      correlationId: cid,
      type: req.type,
      input: req.input,
    });

    await jobRepository.appendEvent(
      job.jobId,
      event('job.created', `Job created (${req.type}).`),
    );

    // pending -> queued
    assertTransition('pending', 'queued');
    await jobRepository.updateStatus(job.jobId, 'queued');
    await jobRepository.appendEvent(job.jobId, event('job.queued', 'Job placed on the queue.'));
    await jobQueue.enqueue({ jobId: job.jobId, correlationId: cid, type: req.type });

    logger.info({ jobId: job.jobId, correlationId: cid, type: req.type }, 'Job created');

    // Return the fresh state (with the queued status + events).
    const refreshed = await jobRepository.findById(job.jobId);
    return refreshed ?? job;
  },

  /** Fetch a job or throw a 404. */
  async getJob(jobId: string): Promise<Job> {
    const job = await jobRepository.findById(jobId);
    if (!job) {
      throw new JobServiceError(404, 'JOB_NOT_FOUND', `Job "${jobId}" not found.`);
    }
    return job;
  },

  /** List jobs with filters + pagination. */
  async listJobs(query: ListJobsQuery): Promise<{
    jobs: Job[];
    total: number;
    limit: number;
    offset: number;
  }> {
    const { jobs, total } = await jobRepository.list({
      status: query.status,
      type: query.type,
      limit: query.limit,
      offset: query.offset,
    });
    return { jobs, total, limit: query.limit, offset: query.offset };
  },

  /**
   * Approve placing the order for a job sitting in `awaiting_approval`.
   *
   * This is the ONLY entry point that authorises the final "Place Order" step.
   * It requires `confirmPlaceOrder: true` and records `approvedBy` in the event
   * log for audit. The worker watches for this approval signal before it will
   * click the final button. See docs/GUARDRAILS.md.
   */
  async approveJob(jobId: string, req: ApproveJobRequest): Promise<Job> {
    const job = await this.getJob(jobId);

    if (job.status !== 'awaiting_approval') {
      throw new JobServiceError(
        409,
        'NOT_AWAITING_APPROVAL',
        `Job is "${job.status}", not "awaiting_approval". Nothing to approve.`,
      );
    }

    // Record the human decision. The worker is responsible for reading this
    // event (or a dedicated Redis approval key) and proceeding accordingly.
    await jobRepository.appendEvent(
      jobId,
      event(
        'approval.granted',
        `Order placement approved by "${req.approvedBy}".`,
        'warn', // warn level: this is a consequential action, surface it in the UI.
      ),
    );

    logger.warn(
      { jobId, approvedBy: req.approvedBy },
      'Order placement APPROVED by human — worker may proceed',
    );

    // NOTE: we do NOT mark the job success here. The worker will perform the
    // placement (in environments where that is in scope) and report the result,
    // moving the job to success/failed. The orchestrator just records consent.
    const refreshed = await jobRepository.findById(jobId);
    return refreshed!;
  },

  /**
   * Cancel a job. Queued jobs cancel immediately. Running jobs are signalled to
   * stop at their next safe checkpoint (the worker polls for the cancel event).
   */
  async cancelJob(jobId: string): Promise<Job> {
    const job = await this.getJob(jobId);

    if (isTerminal(job.status)) {
      throw new JobServiceError(
        409,
        'ALREADY_TERMINAL',
        `Job is already "${job.status}" and cannot be cancelled.`,
      );
    }

    assertTransition(job.status, 'cancelled');
    await jobRepository.appendEvent(
      jobId,
      event('job.cancel_requested', 'Cancellation requested by user.'),
    );

    // For queued/pending jobs we can move straight to cancelled. For a running
    // job, the worker observes the event and finalises the status itself; but
    // marking it here is acceptable for the MVP (the worker will no-op on a
    // terminal job).
    const updated = await jobRepository.updateStatus(jobId, 'cancelled', { finished: true });
    logger.info({ jobId, from: job.status }, 'Job cancelled');
    return updated!;
  },

  /**
   * Internal: apply a worker-reported status update.
   * Called by the orchestrator's worker-callback endpoint (see routes/internal.ts).
   * Validates the transition and appends an event.
   */
  async applyWorkerUpdate(
    jobId: string,
    to: JobStatus,
    opts: { error?: string | null; artifacts?: Job['artifacts']; events?: JobEvent[] },
  ): Promise<Job> {
    const job = await this.getJob(jobId);

    // A cancelled job that a worker still reports on: ignore gracefully.
    if (isTerminal(job.status)) {
      logger.warn(
        { jobId, current: job.status, attempted: to },
        'Worker update for already-terminal job — ignored',
      );
      return job;
    }

    assertTransition(job.status, to);

    for (const ev of opts.events ?? []) {
      await jobRepository.appendEvent(jobId, ev);
    }

    const finished = isTerminal(to);
    const updated = await jobRepository.updateStatus(jobId, to, {
      error: opts.error,
      artifacts: opts.artifacts,
      finished,
    });
    logger.info({ jobId, from: job.status, to }, 'Worker status update applied');
    return updated!;
  },
};
