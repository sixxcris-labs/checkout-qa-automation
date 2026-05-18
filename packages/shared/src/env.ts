/**
 * Shared environment loader.
 *
 * Services run from their own workspace directory (npm sets process.cwd() to
 * the workspace when running `npm run <script> -w <workspace>`). Plain
 * `dotenv.config()` therefore looks for `.env` in e.g. services/api-gateway/
 * and finds nothing. This resolver walks upward from the current directory
 * until it finds the repo-root `.env`, then loads it.
 *
 * Node-only (uses node:fs / node:path). Intentionally NOT re-exported from
 * the package index so the browser bundle never pulls it in.
 */
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { config as dotenvConfig } from 'dotenv';

/**
 * Walk up from `startDir` looking for the first directory that contains a
 * `.env` file. Returns the absolute path to that `.env`, or null if none is
 * found before the filesystem root.
 */
export function findRootEnv(startDir: string = process.cwd()): string | null {
  let dir = resolve(startDir);

  // Stop when dirname(dir) === dir, i.e. we've reached the filesystem root.
  for (;;) {
    const candidate = resolve(dir, '.env');
    if (existsSync(candidate)) return candidate;

    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Locate and load the repo-root `.env`. Existing process.env values are NOT
 * overridden (dotenv default), so container / CI environment variables and
 * values a test sets before import always win.
 *
 * @returns the path that was loaded, or null if no `.env` was found (in which
 *          case process.env is left as-is and config validation will report
 *          any missing required vars).
 */
export function loadRootEnv(startDir: string = process.cwd()): string | null {
  const envPath = findRootEnv(startDir);
  if (envPath) {
    dotenvConfig({ path: envPath });
    return envPath;
  }
  // No .env on disk: rely on real environment variables only.
  dotenvConfig();
  return null;
}
