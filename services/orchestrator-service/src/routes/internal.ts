/**
 * Internal routes — consumed by the API gateway and by workers.
 *
 * These are NOT public. In production they should sit on a private network
 * segment (or carry mTLS / a service token). The gateway is the only public face.
 *
 * Mounted at /internal.
 */
import { Router } from 'express';
import { z } from 'zod';
import {
  approveJobRequestSchema,
  createJobRequestSchema,
  listJobsQuerySchema,
  JOB_STATUSES,
} from '@checkout-qa/shared';
import { jobService, JobServiceError } from '../lib/job-service.js';

export const internalRouter = Router();

/** Helper to pull the correlationId off the inbound header. */
function cid(req: { header(name: string): string | undefined }): string {
  return req.header('x-correlation-id') ?? 'unknown';
}

/** POST /internal/jobs — create + enqueue a job. */
internalRouter.post('/jobs', async (req, res, next) => {
  try {
    const body = createJobRequestSchema.parse(req.body);
    const job = await jobService.createJob(body, cid(req));
    res.status(201).json({ job });
  } catch (err) {
    next(err);
  }
});

/** GET /internal/jobs — list jobs. */
internalRouter.get('/jobs', async (req, res, next) => {
  try {
    const query = listJobsQuerySchema.parse(req.query);
    const result = await jobService.listJobs(query);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

/** GET /internal/jobs/:jobId — fetch one job. */
internalRouter.get('/jobs/:jobId', async (req, res, next) => {
  try {
    const job = await jobService.getJob(req.params.jobId);
    res.json({ job });
  } catch (err) {
    next(err);
  }
});

/** POST /internal/jobs/:jobId/approve — human approval of order placement. */
internalRouter.post('/jobs/:jobId/approve', async (req, res, next) => {
  try {
    const body = approveJobRequestSchema.parse(req.body);
    const job = await jobService.approveJob(req.params.jobId, body);
    res.json({ job });
  } catch (err) {
    next(err);
  }
});

/** POST /internal/jobs/:jobId/cancel — request cancellation. */
internalRouter.post('/jobs/:jobId/cancel', async (req, res, next) => {
  try {
    const job = await jobService.cancelJob(req.params.jobId);
    res.json({ job });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /internal/jobs/:jobId/worker-update — workers report progress here.
 *
 * The worker pushes status transitions, events, and artifact metadata back to
 * the orchestrator so all job state stays in one place (Postgres).
 */
const workerUpdateSchema = z.object({
  status: z.enum(JOB_STATUSES),
  error: z.string().nullable().optional(),
  artifacts: z
    .object({
      dir: z.string(),
      screenshots: z.array(z.string()),
      tracePath: z.string().optional(),
    })
    .nullable()
    .optional(),
  events: z
    .array(
      z.object({
        ts: z.string(),
        step: z.string(),
        level: z.enum(['info', 'warn', 'error']),
        message: z.string(),
        data: z.record(z.unknown()).optional(),
      }),
    )
    .optional(),
});

internalRouter.post('/jobs/:jobId/worker-update', async (req, res, next) => {
  try {
    const body = workerUpdateSchema.parse(req.body);
    const job = await jobService.applyWorkerUpdate(req.params.jobId, body.status, {
      error: body.error,
      artifacts: body.artifacts,
      events: body.events,
    });
    res.json({ job });
  } catch (err) {
    next(err);
  }
});

// Re-export for the error handler to recognise.
export { JobServiceError };
