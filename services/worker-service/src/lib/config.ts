/**
 * Validated configuration for the worker service. Fails fast at boot.
 */
import { config as loadEnv } from 'dotenv';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/**
 * Find the project's `.env` file regardless of how the process was started.
 *
 * Why: when npm runs a workspace script (`npm run dev -w services/worker-service`
 * or via concurrently from the root), it sets `cwd` to the workspace dir. The
 * default `dotenv.config()` then looks for `services/worker-service/.env`,
 * which doesn't exist — so the root `.env` (where WORKER_HEADLESS=true lives)
 * is silently ignored and the worker falls back to inherited shell env. That
 * is exactly how a stale `WORKER_HEADLESS=false` in the user's shell ended
 * up overriding the repo `.env` and forcing visible Chromium windows.
 *
 * We resolve the .env by:
 *   1. Honoring `INIT_CWD` (set by npm to the directory the user invoked
 *      npm from, which is usually the repo root).
 *   2. Walking up from this file's location until we find a `.env`.
 */
function findRepoEnv(): string | undefined {
  if (process.env.INIT_CWD) {
    const candidate = path.join(process.env.INIT_CWD, '.env');
    if (existsSync(candidate)) return candidate;
  }
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 10; depth++) {
    const candidate = path.join(dir, '.env');
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

const envPath = findRepoEnv();
// `override: true` makes the repo `.env` authoritative over inherited shell
// env. Without it, a leftover `WORKER_HEADLESS=false` in the user's shell
// silently wins over the value they typed into `.env`.
loadEnv(envPath ? { path: envPath, override: true } : undefined);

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
  /**
   * When to capture screenshots + Playwright trace.
   *   auto   (default) — only on failures, debug runs, or per-job opt-in
   *   always           — every job, every step (the old behaviour)
   *   never            — never, even on failures (smallest disk footprint)
   * The debug.log / debug.jsonl are always written regardless.
   */
  WORKER_CAPTURE_ARTIFACTS: z.enum(['auto', 'always', 'never']).default('auto'),
  /**
   * Headed Chromium slowMo for live-view jobs (ms between each Playwright op).
   * Only applied when a job opts into liveView. 0 disables the slow-down.
   */
  WORKER_LIVE_VIEW_SLOWMO_MS: z.coerce.number().int().min(0).max(2_000).default(120),
  /**
   * Explicit override: allow live-view jobs to launch a visible Chromium even
   * when WORKER_HEADLESS=true. Off by default. WORKER_HEADLESS=true is the
   * stronger gate — only this flag can punch through it, and only intentionally
   * (e.g. an operator debugging on their own machine).
   */
  WORKER_LIVE_VIEW_HEADED: z
    .string()
    .default('false')
    .transform((s) => s.toLowerCase() === 'true'),
  /**
   * Adaptive-interaction profile selecting how aggressively the worker uses
   * humanized fallbacks when a fast Playwright action does not confirm.
   *   fast            — Playwright only, no fallback (lowest latency)
   *   balanced        — fast first, adaptive fallback on failure (default)
   *   debug-realistic — eager humanized interaction; pair with liveView
   */
  INTERACTION_PROFILE: z
    .enum(['fast', 'balanced', 'debug-realistic'])
    .default('balanced'),
  /** Speed multiplier applied to humanized delays (1.0 = profile defaults). */
  INTERACTION_SPEED_MULTIPLIER: z.coerce.number().min(0.1).max(10).default(1.0),
  /** Adaptive typing rate in characters per minute. 260 ≈ a fast human typist. */
  INTERACTION_TYPING_CPM: z.coerce.number().int().min(60).max(2_000).default(260),
  // Shared secret sent on all requests to the orchestrator /internal routes.
  INTERNAL_SERVICE_TOKEN: z.string().optional(),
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
  version: process.env.npm_package_version ?? '0.1.0',
  // A stable id for this worker process — shows up in logs and the reliable-queue
  // processing list. In containers this is the hostname.
  workerId: process.env.HOSTNAME ?? `worker-${process.pid}`,
} as const;

/**
 * Path to the .env file that was actually loaded (or undefined if none was
 * found). Exposed so the worker can log it at startup — makes it impossible
 * to wonder "is the right .env being used?" without checking files.
 */
export const loadedEnvPath: string | undefined = envPath;

// Startup confirmation. Printed once on import; no secrets, just the keys
// that matter for the "did my config take effect?" question.
console.log(
  `[worker-service] dotenv loaded from: ${envPath ?? '(none — using shell env + defaults)'}; ` +
    `WORKER_HEADLESS=${config.WORKER_HEADLESS}; ` +
    `WORKER_LIVE_VIEW_HEADED=${config.WORKER_LIVE_VIEW_HEADED}; ` +
    `cwd=${process.cwd()}; ` +
    `INIT_CWD=${process.env.INIT_CWD ?? '(unset)'}`,
);
