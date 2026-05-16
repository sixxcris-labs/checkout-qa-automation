/**
 * Thin HTTP client for the orchestrator service.
 *
 * The gateway never touches Postgres or Redis directly — it is a stateless
 * edge layer (auth + validation + routing). All job state lives behind the
 * orchestrator. This keeps the trust boundary small and the gateway easy to scale.
 */
import { request } from 'undici';
import type {
  CreateJobRequest,
  Job,
  ApproveJobRequest,
  ListJobsQuery,
} from '@checkout-qa/shared';
import { config } from './config.js';
import { logger } from './logger.js';

/** Error thrown when the orchestrator returns a non-2xx response. */
export class OrchestratorError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'OrchestratorError';
  }
}

async function call<T>(
  method: string,
  path: string,
  opts: { body?: unknown; query?: Record<string, unknown>; correlationId: string },
): Promise<T> {
  const url = new URL(path, config.ORCHESTRATOR_URL);
  if (opts.query) {
    for (const [k, v] of Object.entries(opts.query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
  }

  const res = await request(url, {
    method: method as 'GET' | 'POST',
    headers: {
      'content-type': 'application/json',
      'x-correlation-id': opts.correlationId,
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });

  const text = await res.body.text();
  const json = text ? JSON.parse(text) : {};

  if (res.statusCode >= 400) {
    const code = json?.error?.code ?? 'ORCHESTRATOR_ERROR';
    const message = json?.error?.message ?? `Orchestrator returned ${res.statusCode}`;
    logger.warn({ correlationId: opts.correlationId, status: res.statusCode, code }, message);
    throw new OrchestratorError(res.statusCode, code, message);
  }

  return json as T;
}

export const orchestratorClient = {
  createJob(body: CreateJobRequest, correlationId: string) {
    return call<{ job: Job }>('POST', '/internal/jobs', { body, correlationId });
  },

  getJob(jobId: string, correlationId: string) {
    return call<{ job: Job }>('GET', `/internal/jobs/${jobId}`, { correlationId });
  },

  listJobs(query: ListJobsQuery, correlationId: string) {
    return call<{ jobs: Job[]; total: number; limit: number; offset: number }>(
      'GET',
      '/internal/jobs',
      { query, correlationId },
    );
  },

  approveJob(jobId: string, body: ApproveJobRequest, correlationId: string) {
    return call<{ job: Job }>('POST', `/internal/jobs/${jobId}/approve`, {
      body,
      correlationId,
    });
  },

  cancelJob(jobId: string, correlationId: string) {
    return call<{ job: Job }>('POST', `/internal/jobs/${jobId}/cancel`, { correlationId });
  },

  health(correlationId: string) {
    return call<{ status: string; checks: Record<string, string> }>(
      'GET',
      '/healthz',
      { correlationId },
    );
  },
};
