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
import { resolveHeadedDecision } from './headed-decision.js';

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
 * The visible/headless decision is resolved here from worker config + the
 * caller's intent — NOT trusted blindly from `opts.headed`. WORKER_HEADLESS=true
 * is the gate: it will keep Chromium headless unless the operator explicitly
 * punched through via WORKER_LIVE_VIEW_HEADED=true or the per-job visible-
 * browser toggle.
 *
 * @param tracePath               If set, Playwright records a trace zip here.
 * @param isLiveView              Legacy live-view flag (diagnostics only — does
 *                                NOT by itself open a visible window).
 * @param visibleBrowserRequested Per-job UI toggle: "Open visible browser".
 * @param slowMoMs                Per-action slowMo when running headed.
 */
export async function openJobBrowser(opts: {
  tracePath?: string;
  isLiveView?: boolean;
  visibleBrowserRequested?: boolean;
  slowMoMs?: number;
}): Promise<JobBrowser> {
  const decision = resolveHeadedDecision({
    workerHeadless: config.WORKER_HEADLESS,
    visibleBrowserRequested: opts.visibleBrowserRequested === true,
    isLiveView: opts.isLiveView === true,
    liveViewHeaded: config.WORKER_LIVE_VIEW_HEADED,
  });

  logger.info(
    {
      WORKER_HEADLESS: config.WORKER_HEADLESS,
      WORKER_LIVE_VIEW_HEADED: config.WORKER_LIVE_VIEW_HEADED,
      isLiveView: opts.isLiveView === true,
      visibleBrowserRequested: opts.visibleBrowserRequested === true,
      headed: decision.headed,
      reason: decision.reason,
    },
    'Resolved browser visibility for job',
  );

  // Headed runs use a one-shot browser process: they're a debugging tool, not a
  // throughput tool, and mixing headed + headless contexts in one Chromium
  // process is awkward. The one-shot is closed in close() below.
  const ownsBrowser = decision.headed;
  const browser = ownsBrowser
    ? await chromium.launch({
        headless: false,
        slowMo: opts.slowMoMs ?? 120,
        args: ['--no-sandbox', '--disable-dev-shm-usage'],
      })
    : await getBrowser();

  if (ownsBrowser) {
    logger.info(
      { slowMoMs: opts.slowMoMs ?? 120, reason: decision.reason },
      'Launching headed Chromium for this job',
    );
  }

  const context = await browser.newContext({
    viewport: { width: 1366, height: 900 },
    locale: 'en-US',
    // Identify honestly as an automated QA agent. A real anti-bot system is
    // free to block this — that is the correct behaviour and we do not work
    // around it.
    userAgent:
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
      'Chrome/120.0.0.0 Safari/537.36 CheckoutQA-Automation/0.1 (+qa-testing-bot)',
    // Always tell origins to skip their HTTP cache. QA jobs verify the current
    // state of a store — they must never see a stale variant list from an
    // intermediary cache.
    extraHTTPHeaders: {
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      Pragma: 'no-cache',
    },
  });

  // Conservative default timeouts; individual safe-actions can override.
  context.setDefaultTimeout(15_000);
  context.setDefaultNavigationTimeout(30_000);


  if (opts.tracePath) {
    await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
  }

  const page = await context.newPage();

  // Disable the browser's own disk/memory cache via CDP so 304s / cached
  // responses from earlier in the run never serve stale product HTML.
  try {
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  } catch (err) {
    logger.warn({ err }, 'Could not disable HTTP cache via CDP — continuing without it');
  }

  const close = async () => {
    try {
      if (opts.tracePath) {
        await context.tracing.stop({ path: opts.tracePath });
      }
      await context.close();
    } catch (err) {
      logger.warn({ err }, 'Error closing job browser context');
    }
    if (ownsBrowser) {
      await browser.close().catch((err) => {
        logger.warn({ err }, 'Error closing one-shot headed Chromium');
      });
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
