/**
 * browser.ts — Playwright browser lifecycle for a single job run.
 *
 * One BrowserContext per job: it is the isolation boundary (own cookies, own
 * storage). We launch a fresh context per job and close it when the run ends,
 * so jobs never leak state into each other.
 *
 * This file deliberately does NOT do anything to evade bot detection. This is a
 * QA tool — it identifies as automation. See docs/GUARDRAILS.md.
 */
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { config } from '../lib/config.js';
import { logger } from '../lib/logger.js';

/** A browser session scoped to one job. Always close() in a finally block. */
export interface JobBrowser {
  context: BrowserContext;
  page: Page;
  close: () => Promise<void>;
}

let sharedBrowser: Browser | null = null;

/**
 * Lazily launch one Chromium process for this worker. Contexts are cheap;
 * browser processes are not, so we reuse the process across jobs.
 */
async function getBrowser(): Promise<Browser> {
  if (sharedBrowser && sharedBrowser.isConnected()) return sharedBrowser;
  logger.info({ headless: config.WORKER_HEADLESS }, 'Launching Chromium');
  sharedBrowser = await chromium.launch({
    headless: config.WORKER_HEADLESS,
    // Standard CI-friendly flags. Nothing here is for evasion.
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  return sharedBrowser;
}

/**
 * Open a fresh, isolated context + page for a job.
 *
 * @param tracePath  If set, Playwright records a trace zip here for debugging.
 */
export async function openJobBrowser(opts: {
  tracePath?: string;
}): Promise<JobBrowser> {
  const browser = await getBrowser();
  const context = await browser.newContext({
    viewport: { width: 1366, height: 900 },
    locale: 'en-US',
    // Identify honestly as an automated QA agent. A real anti-bot system is
    // free to block this — that is the correct behaviour and we do not work
    // around it.
    userAgent:
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
      'Chrome/120.0.0.0 Safari/537.36 CheckoutQA-Automation/0.1 (+qa-testing-bot)',
  });

  // Conservative default timeouts; individual safe-actions can override.
  context.setDefaultTimeout(15_000);
  context.setDefaultNavigationTimeout(30_000);

  if (opts.tracePath) {
    await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
  }

  const page = await context.newPage();

  const close = async () => {
    try {
      if (opts.tracePath) {
        await context.tracing.stop({ path: opts.tracePath });
      }
      await context.close();
    } catch (err) {
      logger.warn({ err }, 'Error closing job browser context');
    }
  };

  return { context, page, close };
}

/** Shut the shared browser down — called on worker graceful shutdown. */
export async function closeBrowser(): Promise<void> {
  if (sharedBrowser) {
    await sharedBrowser.close().catch(() => undefined);
    sharedBrowser = null;
  }
}
