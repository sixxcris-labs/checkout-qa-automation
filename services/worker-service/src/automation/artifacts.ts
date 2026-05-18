/**
 * artifacts.ts — per-job artifact capture (screenshots, HTML dumps, trace zip).
 *
 * Each job gets a directory under ARTIFACT_DIR named by jobId. Screenshots are
 * captured at key checkpoints so a human reviewing a failed run can see exactly
 * what the page looked like.
 *
 * MVP: local filesystem. For multi-worker / containerised deploys, swap the
 * write calls for an S3 (or compatible) upload — the JobArtifacts contract
 * (dir + file names) stays the same. See docs/ARCHITECTURE.md.
 */
import { createWriteStream, type WriteStream } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import type { Page } from 'playwright';
import type { JobArtifacts, JobEvent } from '@checkout-qa/shared';

export interface ArtifactPathContext {
  cwd?: string;
  initCwd?: string;
}

export function resolveRepoRoot(context: ArtifactPathContext = {}): string {
  if (context.initCwd) return context.initCwd;
  if (process.env.INIT_CWD) return process.env.INIT_CWD;
  return resolve(context.cwd ?? process.cwd(), '../..');
}

export function resolveArtifactRoot(
  artifactDir = process.env.ARTIFACT_DIR ?? './artifacts',
  context: ArtifactPathContext = {},
): string {
  if (isAbsolute(artifactDir)) return resolve(artifactDir);
  return resolve(resolveRepoRoot(context), artifactDir);
}

export const artifactRoot = resolveArtifactRoot();

export function shouldCaptureScreenshots(): boolean {
  return process.env.CAPTURE_SCREENSHOTS === 'true' || process.env.DEBUG_ARTIFACTS === 'true';
}

export function resolveRunMetricsRoot(
  artifactDir = process.env.ARTIFACT_DIR ?? './artifacts',
  context: ArtifactPathContext = {},
): string {
  return join(resolveArtifactRoot(artifactDir, context), 'run-metrics');
}

export async function ensureArtifactRoot(): Promise<void> {
  await mkdir(artifactRoot, { recursive: true });
}

async function getLogger() {
  return (await import('../lib/logger.js')).logger;
}

/** Tracks the artifacts produced during one job run. */
export class ArtifactCollector {
  /** Absolute path to this job's artifact directory. */
  readonly absDir: string;
  /** Path relative to ARTIFACT_DIR — what we store in the DB. */
  readonly relDir: string;
  private readonly screenshots: string[] = [];
  private screenshotIndex = 0;
  private traceFile: string | undefined;
  private readonly logFiles: string[] = [];
  private debugLog: WriteStream | undefined;
  private debugJsonl: WriteStream | undefined;

  constructor(private readonly jobId: string, private readonly rootDir = artifactRoot) {
    this.relDir = jobId;
    this.absDir = join(rootDir, jobId);
  }

  /** Create the job's artifact directory + open the debug log streams. */
  async init(): Promise<void> {
    await mkdir(this.rootDir, { recursive: true });
    await mkdir(this.absDir, { recursive: true });
    await writeFile(
      join(this.absDir, '.artifact-root-check.txt'),
      `Artifacts for job ${this.jobId} written at ${this.absDir}\n`,
      'utf8',
    );

    // Open both human-readable and JSONL debug logs. Streams stay open until
    // finalize() so even a crashed run keeps a partial trace on disk.
    this.debugLog = createWriteStream(join(this.absDir, 'debug.log'), {
      flags: 'a',
      encoding: 'utf8',
    });
    this.debugJsonl = createWriteStream(join(this.absDir, 'debug.jsonl'), {
      flags: 'a',
      encoding: 'utf8',
    });
    this.logFiles.push('debug.log', 'debug.jsonl');

    const header =
      `# Checkout QA debug log\n` +
      `# Job ID: ${this.jobId}\n` +
      `# Started: ${new Date().toISOString()}\n` +
      `# Format: [ISO timestamp] LEVEL step :: message :: data?\n` +
      `# ----------------------------------------------------------\n`;
    this.debugLog.write(header);
  }

  /**
   * Append a single JobEvent to the debug log files. Safe to call before init()
   * (the call is a no-op) so the runner can buffer early events.
   */
  appendDebug(event: JobEvent): void {
    if (this.debugLog) {
      const dataPart =
        event.data && Object.keys(event.data).length > 0
          ? ` :: ${safeJson(event.data)}`
          : '';
      const line = `[${event.ts}] ${event.level.toUpperCase().padEnd(5)} ${event.step} :: ${event.message}${dataPart}\n`;
      this.debugLog.write(line);
    }
    if (this.debugJsonl) {
      this.debugJsonl.write(`${safeJson(event)}\n`);
    }
  }

  /** Flush + close the debug log streams. Idempotent. */
  async finalize(): Promise<void> {
    const streams = [this.debugLog, this.debugJsonl];
    this.debugLog = undefined;
    this.debugJsonl = undefined;
    await Promise.all(
      streams.map(
        (stream) =>
          new Promise<void>((resolveClose) => {
            if (!stream) return resolveClose();
            stream.end(() => resolveClose());
          }),
      ),
    );
  }

  /** Suggested trace file path — pass to openJobBrowser({ tracePath }). */
  get tracePath(): string {
    this.traceFile = 'trace.zip';
    return join(this.absDir, this.traceFile);
  }

  /**
   * Capture a full-page screenshot at a named checkpoint.
   * @param name short slug, e.g. "cart", "checkout-filled", "review-page".
   */
  async screenshot(page: Page, name: string, shouldCapture = shouldCaptureScreenshots()): Promise<string> {
    if (!shouldCapture) return '';
    const explicitName = /^\d/.test(name);
    const fileName = explicitName
      ? `${name}.png`
      : `${String(++this.screenshotIndex).padStart(2, '0')}-${name}.png`;
    const filePath = join(this.absDir, fileName);
    try {
      await page.screenshot({ path: filePath, fullPage: true });
      this.screenshots.push(fileName);
      const logger = await getLogger();
      logger.debug({ jobId: this.jobId, fileName }, 'Screenshot captured');
    } catch (err) {
      const logger = await getLogger();
      logger.warn({ jobId: this.jobId, name, err }, 'Screenshot failed');
    }
    return fileName;
  }

  /** Dump the current page HTML — useful when a selector unexpectedly misses. */
  async dumpHtml(page: Page, name: string): Promise<void> {
    try {
      const html = await page.content();
      await writeFile(join(this.absDir, `${name}.html`), html, 'utf8');
    } catch (err) {
      const logger = await getLogger();
      logger.warn({ jobId: this.jobId, name, err }, 'HTML dump failed');
    }
  }

  /** The JobArtifacts record to report back to the orchestrator. */
  toJobArtifacts(): JobArtifacts {
    return {
      dir: this.relDir,
      screenshots: [...this.screenshots],
      tracePath: this.traceFile,
      logs: this.logFiles.length > 0 ? [...this.logFiles] : undefined,
    };
  }
}

/** JSON.stringify that never throws (e.g. on circular structures). */
function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return '"[unserializable]"';
  }
}
