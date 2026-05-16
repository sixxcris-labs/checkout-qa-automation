/**
 * API contract — request/response envelopes and the error model.
 *
 * Shared by the API gateway (producer) and the web app (consumer) so both sides
 * agree on the wire format. See docs/API_CONTRACT.md for the human-readable spec.
 */
import type { Job, JobStatus } from './job.js';

/** Standard error body returned by every non-2xx response. */
export interface ApiError {
  error: {
    /** Stable machine code, e.g. "VALIDATION_FAILED", "JOB_NOT_FOUND". */
    code: string;
    /** Human-readable message. Safe to show in UI. */
    message: string;
    /** Optional field-level validation details. */
    details?: Array<{ path: string; message: string }>;
    /** Correlation id for tracing this request in logs. */
    correlationId?: string;
  };
}

/** POST /v1/jobs response. */
export interface CreateJobResponse {
  job: Job;
}

/** GET /v1/jobs/:id response. */
export interface GetJobResponse {
  job: Job;
}

/** GET /v1/jobs response. */
export interface ListJobsResponse {
  jobs: Job[];
  total: number;
  limit: number;
  offset: number;
}

/** POST /v1/jobs/:id/approve and POST /v1/jobs/:id/cancel response. */
export interface JobActionResponse {
  job: Job;
}

/** GET /healthz response. */
export interface HealthResponse {
  status: 'ok' | 'degraded';
  service: string;
  version: string;
  checks: Record<string, 'ok' | 'fail'>;
}

/** Helper: a status-changed event payload (for future SSE/websocket streaming). */
export interface JobStatusEvent {
  jobId: string;
  status: JobStatus;
  ts: string;
}
