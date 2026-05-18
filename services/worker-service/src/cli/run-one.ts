/**
 * run-one.ts — execute a single checkout flow from a JSON input file, without
 * the queue/orchestrator. Defaults to headless Chromium so it can be driven
 * from CI or a terminal without a window appearing.
 *
 *   npm --workspace services/worker-service run job:run -- --input job.json
 *   npm --workspace services/worker-service run job:run -- --input job.json --headed
 *
 * Exit code:
 *   0  flow reached the review/payment-ready stage
 *   1  flow stopped earlier (reason printed; metrics JSON written)
 *   2  bad CLI usage or invalid input JSON
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import type { CheckoutJobInput, JobEvent } from '@checkout-qa/shared';
import { checkoutJobInputSchema } from '@checkout-qa/shared';
import { logger } from '../lib/logger.js';
import { config } from '../lib/config.js';
import { resolveProfile } from '../automation/interaction-profile.js';
import { JobProfiler } from '../automation/action-profiler.js';
import { ClickMetricsRecorder } from '../analytics/click-metrics.js';
import { runShopifyCheckoutFlow } from '../shopify/checkout-flow.js';
import {
  buildCheckoutRunMetrics,
  writeCheckoutRunMetrics,
} from '../analytics/run-metrics.js';
import { artifactRoot } from '../automation/artifacts.js';

interface Args {
  inputPath: string;
  headless: boolean;
}

function parseArgs(argv: string[]): Args {
  let inputPath: string | undefined;
  let headless = true;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--input' || arg === '-i') {
      inputPath = argv[++i];
    } else if (arg === '--headed') {
      headless = false;
    } else if (arg === '--headless') {
      headless = true;
    } else if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      printHelp();
      process.exit(2);
    }
  }
  if (!inputPath) {
    console.error('Missing required --input <path>');
    printHelp();
    process.exit(2);
  }
  return { inputPath, headless };
}

function printHelp(): void {
  console.log(`Usage: run-one --input <job.json> [--headed]

  --input, -i <path>   Path to a JSON file matching checkoutJobInputSchema
  --headless           Run Chromium headless (default)
  --headed             Run Chromium with a visible window
  --help, -h           Show this help
`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  const raw = await readFile(path.resolve(args.inputPath), 'utf8').catch((err) => {
    console.error(`Could not read input file ${args.inputPath}: ${(err as Error).message}`);
    process.exit(2);
  });
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (err) {
    console.error(`Input file is not valid JSON: ${(err as Error).message}`);
    process.exit(2);
  }
  const parsed = checkoutJobInputSchema.safeParse(parsedJson);
  if (!parsed.success) {
    console.error('Input file failed schema validation:');
    for (const issue of parsed.error.issues) {
      console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
    }
    process.exit(2);
  }
  const input: CheckoutJobInput = parsed.data;

  const jobId = `cli-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const startedAt = new Date().toISOString();
  logger.info(
    { jobId, headless: args.headless, storeUrl: input.storeUrl },
    'Starting one-off checkout flow.',
  );

  const events: JobEvent[] = [];
  const emit = (event: JobEvent): void => {
    events.push(event);
    // Concise stdout echo so progress is visible without artifact dirs.
    const prefix = event.level === 'error' ? 'ERR ' : event.level === 'warn' ? 'WRN ' : '    ';
    process.stdout.write(`${prefix}${event.step.padEnd(40)} ${event.message}\n`);
  };

  const profile = resolveProfile({
    name: config.INTERACTION_PROFILE,
    speedMultiplier: config.INTERACTION_SPEED_MULTIPLIER,
    typingCpm: config.INTERACTION_TYPING_CPM,
  });
  const profiler = new JobProfiler();
  const clickMetrics = new ClickMetricsRecorder(Date.now());

  // Launch Chromium directly with an explicit headless flag — bypassing the
  // worker's shared-browser pool so the CLI choice always wins.
  const browser = await chromium.launch({
    headless: args.headless,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const context = await browser.newContext({
    viewport: { width: 1366, height: 900 },
    locale: 'en-US',
    userAgent:
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
      'Chrome/120.0.0.0 Safari/537.36 CheckoutQA-Automation/0.1 (+qa-testing-bot)',
    extraHTTPHeaders: {
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      Pragma: 'no-cache',
    },
  });
  context.setDefaultTimeout(15_000);
  context.setDefaultNavigationTimeout(30_000);
  const page = await context.newPage();
  try {
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  } catch {
    /* non-fatal */
  }

  let exitCode = 0;
  try {
    profiler.mark('job.total');
    const result = await runShopifyCheckoutFlow({
      page,
      input,
      emit,
      // No screenshots for CLI runs — keep the directory clean.
      checkpoint: async () => undefined,
      shouldCaptureScreenshots: false,
      cancellation: { cancelled: false },
      profile,
      profiler,
      clickMetrics,
    });
    profiler.finish('job.total', true);
    profiler.setFinalStopReason(result.stoppedReason ?? null);

    if (!result.reachedReview) {
      exitCode = 1;
    }
    console.log(
      `\nResult: reachedReview=${result.reachedReview} reason=${result.stoppedReason ?? 'n/a'}`,
    );
  } catch (err) {
    profiler.finish('job.total', false);
    const messageText = err instanceof Error ? err.message : String(err);
    profiler.setFinalStopReason(messageText);
    console.error(`\nFlow threw: ${messageText}`);
    exitCode = 1;
  } finally {
    await context.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
  }

  const finishedAt = new Date().toISOString();
  try {
    const snapshot = profiler.snapshot();
    const profileSummary = {
      ...snapshot,
      finalStopReason: snapshot.finalStopReason ?? undefined,
    };
    const metrics = buildCheckoutRunMetrics({
      jobId,
      target: input.target,
      startedAt,
      finishedAt,
      storeUrl: input.storeUrl,
      productUrl: input.productUrl,
      status: exitCode === 0 ? 'successful' : 'failed',
      failureReason: exitCode === 0 ? null : (snapshot.finalStopReason ?? 'flow did not reach review'),
      events,
      profileSummary,
      clicks: {
        summary: clickMetrics.getSummary(),
        timeline: clickMetrics.getTimeline(),
      },
    });
    const written = await writeCheckoutRunMetrics({ artifactRoot, metrics });
    console.log(`Metrics: ${written.metricsJson}`);
  } catch (err) {
    console.error(`Could not write metrics JSON: ${(err as Error).message}`);
  }

  process.exit(exitCode);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
