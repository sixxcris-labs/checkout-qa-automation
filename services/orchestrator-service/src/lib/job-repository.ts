/**
 * Job repository — all SQL for the `jobs` table lives here. The rest of the
 * service talks to jobs through this module, never raw SQL. (Separation of
 * concerns; makes the data layer swappable and testable.)
 */
import pg from 'pg';
import type {
  Job,
  JobEvent,
  JobStatus,
  JobType,
  JobArtifacts,
  CheckoutJobInput,
  FingerprintJobInput,
} from '@checkout-qa/shared';
import { pool } from '../lib/db.js';

/** Shape of a row coming back from Postgres (snake_case columns). */
interface JobRow {
  job_id: string;
  correlation_id: string;
  type: JobType;
  status: JobStatus;
  input: CheckoutJobInput | FingerprintJobInput;
  artifacts: JobArtifacts | null;
  events: JobEvent[];
  error: string | null;
  attempt: number;
  created_at: Date;
  updated_at: Date;
  finished_at: Date | null;
}

/** Map a DB row to the shared `Job` shape (camelCase, ISO timestamps). */
function rowToJob(row: JobRow): Job {
  return {
    jobId: row.job_id,
    correlationId: row.correlation_id,
    type: row.type,
    status: row.status,
    input: row.input,
    artifacts: row.artifacts,
    events: row.events ?? [],
    error: row.error,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    finishedAt: row.finished_at ? row.finished_at.toISOString() : null,
  };
}

export interface CreateJobParams {
  correlationId: string;
  type: JobType;
  input: CheckoutJobInput | FingerprintJobInput;
}

export const jobRepository = {
  /** Insert a new job in `pending` status. */
  async create(params: CreateJobParams): Promise<Job> {
    const { rows } = await pool.query<JobRow>(
      `INSERT INTO jobs (correlation_id, type, input, status)
       VALUES ($1, $2, $3, 'pending')
       RETURNING *`,
      [params.correlationId, params.type, JSON.stringify(params.input)],
    );
    return rowToJob(rows[0]!);
  },

  /** Fetch one job by id, or null if it doesn't exist. */
  async findById(jobId: string): Promise<Job | null> {
    const { rows } = await pool.query<JobRow>('SELECT * FROM jobs WHERE job_id = $1', [
      jobId,
    ]);
    return rows[0] ? rowToJob(rows[0]) : null;
  },

  /** List jobs newest-first with optional status/type filters. */
  async list(opts: {
    status?: string;
    type?: JobType;
    limit: number;
    offset: number;
  }): Promise<{ jobs: Job[]; total: number }> {
    const where: string[] = [];
    const args: unknown[] = [];

    if (opts.status) {
      args.push(opts.status);
      where.push(`status = $${args.length}`);
    }
    if (opts.type) {
      args.push(opts.type);
      where.push(`type = $${args.length}`);
    }
    const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const countResult = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM jobs ${whereClause}`,
      args,
    );
    const total = Number(countResult.rows[0]?.count ?? 0);

    args.push(opts.limit, opts.offset);
    const { rows } = await pool.query<JobRow>(
      `SELECT * FROM jobs ${whereClause}
       ORDER BY created_at DESC
       LIMIT $${args.length - 1} OFFSET $${args.length}`,
      args,
    );

    return { jobs: rows.map(rowToJob), total };
  },

  /**
   * Update a job's status, optionally setting error / artifacts / finishedAt.
   * Returns the updated job, or null if the id was not found.
   */
  async updateStatus(
    jobId: string,
    status: JobStatus,
    opts: { error?: string | null; artifacts?: JobArtifacts | null; finished?: boolean } = {},
  ): Promise<Job | null> {
    const sets: string[] = ['status = $2'];
    const args: unknown[] = [jobId, status];

    if (opts.error !== undefined) {
      args.push(opts.error);
      sets.push(`error = $${args.length}`);
    }
    if (opts.artifacts !== undefined) {
      args.push(opts.artifacts ? JSON.stringify(opts.artifacts) : null);
      sets.push(`artifacts = $${args.length}`);
    }
    if (opts.finished) {
      sets.push('finished_at = now()');
    }

    const { rows } = await pool.query<JobRow>(
      `UPDATE jobs SET ${sets.join(', ')} WHERE job_id = $1 RETURNING *`,
      args,
    );
    return rows[0] ? rowToJob(rows[0]) : null;
  },

  /**
   * Append an event to a job's timeline atomically (jsonb || jsonb).
   * Avoids a read-modify-write race between the orchestrator and workers.
   */
  async appendEvent(jobId: string, event: JobEvent): Promise<Job | null> {
    const { rows } = await pool.query<JobRow>(
      `UPDATE jobs
         SET events = events || $2::jsonb
       WHERE job_id = $1
       RETURNING *`,
      [jobId, JSON.stringify([event])],
    );
    return rows[0] ? rowToJob(rows[0]) : null;
  },

  /** Increment the attempt counter (used on retry). */
  async incrementAttempt(jobId: string): Promise<void> {
    await pool.query('UPDATE jobs SET attempt = attempt + 1 WHERE job_id = $1', [jobId]);
  },

  /** Run a function inside a transaction with a dedicated client. */
  async withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },
};
