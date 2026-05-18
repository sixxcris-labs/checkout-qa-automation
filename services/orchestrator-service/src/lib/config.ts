/**
 * Validated configuration for the orchestrator service. Fails fast at boot.
 */
import { loadRootEnv } from '@checkout-qa/shared/env';
import { z } from 'zod';

// Load the repo-root .env regardless of which workspace dir we run from.
loadRootEnv();

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'staging', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  ORCHESTRATOR_PORT: z.coerce.number().int().positive().default(4001),
  DATABASE_URL: z.string().url('DATABASE_URL must be a valid postgres URL'),
  REDIS_URL: z.string().url('REDIS_URL must be a valid redis URL'),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('✗ Invalid orchestrator configuration:');
  for (const issue of parsed.error.issues) {
    console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
  }
  process.exit(1);
}

export const config = {
  ...parsed.data,
  serviceName: 'orchestrator-service',
  version: process.env.npm_package_version ?? '0.1.0',
} as const;
