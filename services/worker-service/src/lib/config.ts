/**
 * Validated configuration for the worker service. Fails fast at boot.
 */
import { loadRootEnv } from '@checkout-qa/shared/env';
import { z } from 'zod';

// Load the repo-root .env regardless of which workspace dir we run from.
loadRootEnv();

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'staging', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  REDIS_URL: z.string().url('REDIS_URL must be a valid redis URL'),
  ORCHESTRATOR_URL: z.string().url().default('http://localhost:4001'),
  // How many browser jobs this single worker process runs at once.
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(20).default(2),
  // Run Chromium headless. false = visible window (handy for local debugging).
  WORKER_HEADLESS: z
    .string()
    .default('true')
    .transform((s) => s.toLowerCase() !== 'false'),
  // Per-job hard ceiling. A run exceeding this is failed with a timeout error.
  WORKER_JOB_TIMEOUT_MS: z.coerce.number().int().positive().default(180_000),
  // Where screenshots / traces / HTML dumps are written.
  ARTIFACT_DIR: z.string().default('./artifacts'),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('✗ Invalid worker configuration:');
  for (const issue of parsed.error.issues) {
    console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
  }
  process.exit(1);
}

export const config = {
  ...parsed.data,
  serviceName: 'worker-service',
  version: process.env.npm_package_version ?? '0.1.0',
  // A stable id for this worker process — shows up in logs and the reliable-queue
  // processing list. In containers this is the hostname.
  workerId: process.env.HOSTNAME ?? `worker-${process.pid}`,
} as const;
