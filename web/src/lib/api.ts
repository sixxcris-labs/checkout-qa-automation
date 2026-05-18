/**
 * api.ts — typed client for the API gateway.
 *
 * All request/response shapes come from @checkout-qa/shared, so the dashboard
 * and the backend can never drift apart silently.
 */
import type {
  Job,
  CreateJobRequest,
  CreateJobResponse,
  GetJobResponse,
  ListJobsResponse,
  JobActionResponse,
  ApproveJobRequest,
  ApiError,
} from '@checkout-qa/shared';

/**
 * Resolved API base URL. Comes from VITE_API_BASE_URL in the repo-root .env
 * (Vite envDir is pointed there). Falls back to the local gateway default.
 * Exported so the UI can show the exact URL it is targeting.
 */
export const API_BASE_URL: string =
  import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:4000';

const API_KEY = import.meta.env.VITE_API_KEY ?? '';

if (!import.meta.env.VITE_API_BASE_URL) {
  console.warn(
    '[api] VITE_API_BASE_URL is not set — falling back to %s. ' +
      'Check the repo-root .env and restart `npm run dev`.',
    API_BASE_URL,
  );
}
if (!API_KEY) {
  console.warn(
    '[api] VITE_API_KEY is not set — requests will be rejected with 401. ' +
      'Set VITE_API_KEY in the repo-root .env and restart `npm run dev`.',
  );
}

const BASE_URL = API_BASE_URL;

/** Error thrown for any non-2xx response, carrying the gateway's ApiError. */
export class ApiClientError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: ApiError['error']['details'],
  ) {
    super(message);
    this.name = 'ApiClientError';
  }
}

async function http<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      'x-api-key': API_KEY,
      ...(init?.headers ?? {}),
    },
  });

  const text = await res.text();
  const json = text ? JSON.parse(text) : {};

  if (!res.ok) {
    const err = (json as ApiError).error;
    throw new ApiClientError(
      res.status,
      err?.code ?? 'UNKNOWN',
      err?.message ?? `Request failed (${res.status})`,
      err?.details,
    );
  }
  return json as T;
}

export const api = {
  createJob(body: CreateJobRequest): Promise<CreateJobResponse> {
    return http<CreateJobResponse>('/v1/jobs', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  listJobs(params?: { status?: string; limit?: number }): Promise<ListJobsResponse> {
    const q = new URLSearchParams();
    if (params?.status) q.set('status', params.status);
    if (params?.limit) q.set('limit', String(params.limit));
    const qs = q.toString();
    return http<ListJobsResponse>(`/v1/jobs${qs ? `?${qs}` : ''}`);
  },

  getJob(jobId: string): Promise<GetJobResponse> {
    return http<GetJobResponse>(`/v1/jobs/${jobId}`);
  },

  approveJob(jobId: string, body: ApproveJobRequest): Promise<JobActionResponse> {
    return http<JobActionResponse>(`/v1/jobs/${jobId}/approve`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  cancelJob(jobId: string): Promise<JobActionResponse> {
    return http<JobActionResponse>(`/v1/jobs/${jobId}/cancel`, { method: 'POST' });
  },
};

export type { Job };
