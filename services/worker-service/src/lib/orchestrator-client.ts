/**
 * Client for reporting job progress back to the orchestrator.
 *
 * The worker owns no persistent state. Everything it learns during a run —
 * status transitions, events, artifact paths — is pushed to the orchestrator,
 * which is the single source of truth (Postgres).
 */
import { request } from 'undici';
import type { JobEvent, JobStatus, JobArtifacts, Job } from '@checkout-qa/shared';
import { config } from './config.js';

export interface WorkerUpdate {
  status: JobStatus;
  error?: string | null;
  artifacts?: JobArtifacts | null;
  events?: JobEvent[];
}

export const orchestratorClient = {
  /** Push a status / progress update for a job. */
  async reportUpdate(
    jobId: string,
    correlationId: string,
    update: WorkerUpdate,
  ): Promise<void> {
    const url = new URL(`/internal/jobs/${jobId}/worker-update`, config.ORCHESTRATOR_URL);
    const res = await request(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-correlation-id': correlationId,
        ...(config.INTERNAL_SERVICE_TOKEN ? { 'x-internal-service-token': config.INTERNAL_SERVICE_TOKEN } : {}),
      },
      body: JSON.stringify(update),
    });
    if (res.statusCode >= 400) {
      const text = await res.body.text();
      throw new Error(`Orchestrator update failed: ${res.statusCode} ${text}`);
    }
    await res.body.text();
  },

  /** Fetch the current job state — used to check for approval / cancellation. */
  async getJob(jobId: string, correlationId: string): Promise<Job | null> {
    const url = new URL(`/internal/jobs/${jobId}`, config.ORCHESTRATOR_URL);
    const res = await request(url, {
      method: 'GET',
      headers: {
        'x-correlation-id': correlationId,
        ...(config.INTERNAL_SERVICE_TOKEN ? { 'x-internal-service-token': config.INTERNAL_SERVICE_TOKEN } : {}),
      },
    });
    const text = await res.body.text();
    if (res.statusCode >= 400) return null;
    const json = JSON.parse(text) as { job: Job };
    return json.job;
  },
};
