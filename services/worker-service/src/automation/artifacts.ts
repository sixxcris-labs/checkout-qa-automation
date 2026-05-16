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
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Page } from 'playwright';
import type { JobArtifacts } from '@checkout-qa/shared';
import { config } from '../lib/config.js';
import { logger } from '../lib/logger.js';

/** Tracks the artifacts produced during one job run. */
export class ArtifactCollector {
  /** Absolute path to this job's artifact directory. */
  readonly absDir: string;
  /** Path relative to ARTIFACT_DIR — what we store in the DB. */
  readonly relDir: string;
  private readonly screenshots: string[] = [];
  private traceFile: string | undefined;

  constructor(private readonly jobId: string) {
    this.relDir = jobId;
    this.absDir = resolve(config.ARTIFACT_DIR, jobId);
  }

  /** Create the job's artifact directory. Call once before capturing anything. */
  async init(): Promise<void> {
    await mkdir(this.absDir, { recursive: true });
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
  async screenshot(page: Page, name: string): Promise<string> {
    const fileName = `${String(this.screenshots.length + 1).padStart(2, '0')}-${name}.png`;
    const filePath = join(this.absDir, fileName);
    try {
      await page.screenshot({ path: filePath, fullPage: true });
      this.screenshots.push(fileName);
      logger.debug({ jobId: this.jobId, fileName }, 'Screenshot captured');
    } catch (err) {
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
      logger.warn({ jobId: this.jobId, name, err }, 'HTML dump failed');
    }
  }

  /** The JobArtifacts record to report back to the orchestrator. */
  toJobArtifacts(): JobArtifacts {
    return {
      dir: this.relDir,
      screenshots: [...this.screenshots],
      tracePath: this.traceFile,
    };
  }
}
