/**
 * /v1/jobs routes — the public job API.
 *
 * The gateway's job here is narrow: validate the request body/params against the
 * shared Zod schemas, then forward to the orchestrator. It holds no state.
 *
 * Contract: see docs/API_CONTRACT.md.
 */
import { Router } from 'express';
import {
  approveJobRequestSchema,
  createJobRequestSchema,
  listJobsQuerySchema,
} from '@checkout-qa/shared';
import type {
  CreateJobResponse,
  GetJobResponse,
  ListJobsResponse,
  JobActionResponse,
} from '@checkout-qa/shared';
import { orchestratorClient } from '../lib/orchestrator-client.js';

export const jobsRouter = Router();

/**
 * POST /v1/jobs
 * Create a checkout-QA (or fingerprint-QA) job.
 */
jobsRouter.post('/', async (req, res, next) => {
  try {
    // Throws ZodError -> caught by the global error handler.
    const body = createJobRequestSchema.parse(req.body);
    const { job } = await orchestratorClient.createJob(body, req.correlationId);
    const response: CreateJobResponse = { job };
    res.status(201).json(response);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /v1/jobs
 * List jobs, newest first. Supports ?status, ?type, ?limit, ?offset.
 */
jobsRouter.get('/', async (req, res, next) => {
  try {
    const query = listJobsQuerySchema.parse(req.query);
    const result = await orchestratorClient.listJobs(query, req.correlationId);
    const response: ListJobsResponse = result;
    res.json(response);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /v1/jobs/:jobId
 * Fetch a single job, including its full event timeline and artifacts.
 */
jobsRouter.get('/:jobId', async (req, res, next) => {
  try {
    const { job } = await orchestratorClient.getJob(req.params.jobId, req.correlationId);
    const response: GetJobResponse = { job };
    res.json(response);
  } catch (err) {
    next(err);
  }
});

/**
 * POST /v1/jobs/:jobId/approve
 *
 * The explicit human-in-the-loop confirmation step. Only meaningful for a job
 * sitting in `awaiting_approval`. The body must carry `confirmPlaceOrder: true`
 * and `approvedBy`. Without this call, the worker NEVER places the order.
 * See docs/GUARDRAILS.md.
 */
jobsRouter.post('/:jobId/approve', async (req, res, next) => {
  try {
    const body = approveJobRequestSchema.parse(req.body);
    const { job } = await orchestratorClient.approveJob(
      req.params.jobId,
      body,
      req.correlationId,
    );
    const response: JobActionResponse = { job };
    res.json(response);
  } catch (err) {
    next(err);
  }
});

/**
 * POST /v1/jobs/:jobId/cancel
 * Request cancellation. A queued job is cancelled immediately; a running job
 * is signalled to stop at its next safe checkpoint.
 */
jobsRouter.post('/:jobId/cancel', async (req, res, next) => {
  try {
    const { job } = await orchestratorClient.cancelJob(req.params.jobId, req.correlationId);
    const response: JobActionResponse = { job };
    res.json(response);
  } catch (err) {
    next(err);
  }
});
