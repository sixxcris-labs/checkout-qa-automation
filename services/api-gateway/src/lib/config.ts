/**
 * Centralised, validated configuration for the API gateway.
 * Fails fast at boot if something required is missing or malformed.
 */
import { loadRootEnv } from '@checkout-qa/shared/env';
import { z } from 'zod';

// Load the repo-root .env regardless of which workspace dir we run from.
loadRootEnv();

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'staging', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  API_GATEWAY_PORT: z.coerce.number().int().positive().default(4000),
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:5173')
    .transform((s) => s.split(',').map((o) => o.trim())),
  // Static key for dashboard -> gateway. Replace with OIDC/JWT before production.
  API_KEY: z.string().min(1, 'API_KEY must be set'),
  ORCHESTRATOR_URL: z.string().url().default('http://localhost:4001'),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('✗ Invalid API gateway configuration:');
  for (const issue of parsed.error.issues) {
    console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
  }
  process.exit(1);
}

export const config = {
  ...parsed.data,
  serviceName: 'api-gateway',
  version: process.env.npm_package_version ?? '0.1.0',
} as const;
