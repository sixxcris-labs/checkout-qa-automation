import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { JobEvent } from '@checkout-qa/shared';
import { calculateCheckoutReadinessScore } from '../shopify/checkout-readiness-score.js';
import type { CheckoutState } from '../shopify/checkout-state-detector.js';
import { resolveRunMetricsRoot } from '../automation/artifacts.js';
import type { ClickMetric, ClickMetricsSummary } from './click-metrics.js';

export interface StepTiming {
  step: string;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  ok: boolean;
}

export interface ProfileSummary {
  totalDurationMs?: number;
  perStep?: StepTiming[];
  counters?: {
    fastActions?: number;
    adaptiveRetries?: number;
    failedSelectors?: number;
    iframeInteractions?: number;
    pressSequentialFallbacks?: number;
    domFallbacks?: number;
    coveredElementRecoveries?: number;
    coveredElementRecoverySuccesses?: number;
    overlayDismissAttempts?: number;
    overlayDismissSuccesses?: number;
    addToCartReadyWaits?: number;
    checkoutHydrationRetries?: number;
    checkoutOverlayDismissals?: number;
    checkoutStateDetections?: number;
    checkoutUnknownStateCount?: number;
    checkoutFinalDetectionRetries?: number;
  };
  finalStopReason?: string;
}

export interface CheckoutRunMetrics {
  jobId: string;
  status: 'successful' | 'failed';
  durationMs: number;
  failureReason: string | null;
  target: string;
  startedAt: string;
  finishedAt: string;
  storeUrl?: string;
  productUrl?: string;
  finalUrl?: string;
  readinessScore: number;
  readinessLevel: 'complete' | 'good' | 'partial' | 'weak' | 'failed';
  finalStopReason: string;
  queueOrThrottleDetected: boolean;
  throttleUrlDetected: boolean;
  queueMetrics: {
    queueHitCount: number;
    throttleUrlHitCount: number;
    loadingShellHitCount: number;
    hydrationTimeoutCount: number;
    firstQueueDetectedAt?: string;
    lastQueueDetectedAt?: string;
    queueUrls: string[];
  };
  productLoaded: boolean;
  variantSelected: boolean;
  addToCartConfirmed: boolean;
  checkoutEntered: boolean;
  checkoutHydrationSuccess: boolean;
  checkoutHydrationExitReason:
    | 'fields_visible'
    | 'payment_frame_visible'
    | 'final_cta_visible'
    | 'order_summary_visible'
    | 'continue_cta_visible'
    | 'queue_detected'
    | 'timeout'
    | null;
  checkoutFieldsReady: boolean;
  paymentFrameDetected: boolean;
  testPaymentFilled: boolean;
  submitPaymentButtonVisible: boolean;
  finalPaymentReady: boolean;
  lastDetectedState: CheckoutState | null;
  nikeFailureType?: string;
  modalTitle?: string;
  modalText?: string;
  modalButtons?: string[];
  selectedSize?: string;
  screenshotPath?: string | null;
  productResolver?:
    | {
        enabled: true;
        resolved: true;
        storeUrl: string;
        source: string;
        keywords: string[];
        productUrl: string;
        title: string;
        handle: string;
        vendor?: string;
        tags: string[];
        matchScore: number;
        matchedTerms: string[];
        topCandidates: Array<{
          title: string;
          handle: string;
          score: number;
          matchedTerms: string[];
        }>;
      }
    | {
        enabled: true;
        resolved: false;
        storeUrl?: string;
        keywords: string[];
        failureReason: string;
        message: string;
        topCandidates?: Array<{ title: string; handle: string; score: number }>;
      };
  unknownCheckoutDiagnostics?: {
    url: string;
    documentTitle: string;
    bodyTextSample: string;
    visibleInputCount: number;
    visibleButtonLabels: string[];
    visibleLinkLabels: string[];
    iframeCount: number;
    iframeSources: string[];
    formCount: number;
    modalCount: number;
    hasLoadingIndicators: boolean;
    hasSigninOrMemberKeywords: boolean;
    hasCartOrSummaryKeywords: boolean;
  };
  durationsMs: Record<string, number | undefined>;
  counters: {
    adaptiveRetries: number;
    failedSelectors: number;
    iframeInteractions: number;
    domFallbacks: number;
    pressSequentialFallbacks: number;
    coveredElementRecoveries: number;
    coveredElementRecoverySuccesses: number;
    overlayDismissAttempts: number;
    overlayDismissSuccesses: number;
    addToCartReadyWaits: number;
    checkoutHydrationRetries: number;
    checkoutOverlayDismissals: number;
    checkoutStateDetections: number;
    checkoutUnknownStateCount: number;
    checkoutFinalDetectionRetries: number;
  };
  events: {
    total: number;
    warn: number;
    error: number;
  };
  clicks: {
    summary: ClickMetricsSummary;
    timeline: ClickMetric[];
  };
}

function hasEvent(events: JobEvent[], step: string): boolean {
  return events.some((event) => event.step === step);
}

function getEventUrl(event: JobEvent): string | undefined {
  const url = event.data?.url;
  return typeof url === 'string' ? url : undefined;
}

function isQueueEvent(event: JobEvent): boolean {
  const url = getEventUrl(event)?.toLowerCase() ?? '';

  return (
    event.step === 'queue_or_throttle.detected' ||
    event.step === 'checkout.loading_shell_detected' ||
    event.step === 'checkout.hydration_wait.timeout' ||
    url.includes('/throttle') ||
    url.includes('queue') ||
    url.includes('waiting-room')
  );
}

function isQueueExitEvent(event: JobEvent): boolean {
  return (
    event.step === 'checkout.hydration_wait.success' ||
    event.step === 'checkout.fields_ready' ||
    event.step === 'payment.frame_detected' ||
    event.step === 'checkout.final_payment_ready'
  );
}

function calculateDurationMs(startedAt: string, finishedAt: string): number {
  const started = Date.parse(startedAt);
  const finished = Date.parse(finishedAt);
  if (!Number.isFinite(started) || !Number.isFinite(finished)) return 0;
  return Math.max(0, finished - started);
}

export function calculateQueueMetrics(events: JobEvent[]) {
  let inQueue = false;
  let queueHitCount = 0;
  let throttleUrlHitCount = 0;
  let loadingShellHitCount = 0;
  let hydrationTimeoutCount = 0;
  let firstQueueDetectedAt: string | undefined;
  let lastQueueDetectedAt: string | undefined;
  const queueUrls = new Set<string>();

  for (const event of events) {
    const rawUrl = getEventUrl(event);
    const url = rawUrl?.toLowerCase() ?? '';

    if (url.includes('/throttle')) {
      throttleUrlHitCount += 1;
      if (rawUrl) queueUrls.add(rawUrl);
    }

    if (event.step === 'checkout.loading_shell_detected') {
      loadingShellHitCount += 1;
    }

    if (event.step === 'checkout.hydration_wait.timeout') {
      hydrationTimeoutCount += 1;
    }

    if (isQueueEvent(event)) {
      if (!inQueue) {
        queueHitCount += 1;
        inQueue = true;
      }

      firstQueueDetectedAt ??= event.ts;
      lastQueueDetectedAt = event.ts;
      if (rawUrl) queueUrls.add(rawUrl);
      continue;
    }

    if (isQueueExitEvent(event)) {
      inQueue = false;
    }
  }

  return {
    queueHitCount,
    throttleUrlHitCount,
    loadingShellHitCount,
    hydrationTimeoutCount,
    firstQueueDetectedAt,
    lastQueueDetectedAt,
    queueUrls: [...queueUrls],
  };
}

function duration(summary: ProfileSummary | undefined, step: string): number | undefined {
  return summary?.perStep?.find((item) => item.step === step)?.durationMs;
}

function latestUrl(events: JobEvent[]): string | undefined {
  for (const event of [...events].reverse()) {
    const url = getEventUrl(event);
    if (url) return url;
  }
  return undefined;
}

function lastDetectedState(events: JobEvent[]): CheckoutState | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (!event || event.step !== 'state.detected') continue;
    const state = event.data?.state;
    if (typeof state === 'string') return state as CheckoutState;
  }
  return null;
}

/**
 * Reconcile the event-derived lastDetectedState with terminal readiness
 * booleans. The state.detected events fire BEFORE the payment/submit path
 * completes, so the raw value can be stale (e.g. checkout_empty_or_blocked
 * on a fully-successful run). This function only **upgrades** — it never
 * downgrades a state that already indicates payment/review readiness.
 */
function reconcileLastDetectedState(args: {
  eventState: CheckoutState | null;
  finalPaymentReady: boolean;
  submitPaymentButtonVisible: boolean;
  paymentFrameDetected: boolean;
  checkoutFieldsReady: boolean;
  checkoutEntered: boolean;
}): CheckoutState | null {
  const {
    eventState,
    finalPaymentReady,
    submitPaymentButtonVisible,
    paymentFrameDetected,
    checkoutFieldsReady,
    checkoutEntered,
  } = args;

  // States that already indicate the checkout reached payment/review — no
  // reconciliation needed.
  const ALREADY_TERMINAL: ReadonlySet<CheckoutState> = new Set([
    'checkout_review_or_payment_ready',
    'review_ready',
    'checkout_payment',
  ]);
  if (eventState && ALREADY_TERMINAL.has(eventState)) return eventState;

  // Priority-ordered upgrade from readiness booleans.
  if (finalPaymentReady) return 'checkout_review_or_payment_ready';
  if (submitPaymentButtonVisible) return 'checkout_review_or_payment_ready';
  if (paymentFrameDetected) return 'checkout_payment';
  if (checkoutFieldsReady) return 'checkout_contact_or_shipping';

  // checkout_empty_or_blocked: preserve only when checkout was entered but no
  // positive readiness signal exists.
  if (
    eventState === 'checkout_empty_or_blocked' &&
    checkoutEntered &&
    !checkoutFieldsReady &&
    !paymentFrameDetected &&
    !submitPaymentButtonVisible &&
    !finalPaymentReady
  ) {
    return 'checkout_empty_or_blocked';
  }

  return eventState;
}

export function buildCheckoutRunMetrics(args: {
  jobId: string;
  target: string;
  startedAt: string;
  finishedAt: string;
  storeUrl?: string;
  productUrl?: string;
  status: 'successful' | 'failed';
  failureReason: string | null;
  events: JobEvent[];
  profileSummary?: ProfileSummary;
  clicks: {
    summary: ClickMetricsSummary;
    timeline: ClickMetric[];
  };
}): CheckoutRunMetrics {
  const { events, profileSummary } = args;
  const readiness = calculateCheckoutReadinessScore(events);
  const queueMetrics = calculateQueueMetrics(events);
  // If the checkout later proved actionable, the hydration timeout was a
  // false negative — don't count it as a real timeout in the surfaced metric.
  const lateActionabilityForCounter =
    hasEvent(events, 'checkout.fields_ready') ||
    hasEvent(events, 'payment.frame_detected') ||
    hasEvent(events, 'checkout.final_payment_ready');
  if (lateActionabilityForCounter) {
    queueMetrics.hydrationTimeoutCount = 0;
  }

  // Hydration: prefer the structured success event's exit reason; if hydration
  // timed out but the run still produced fillable fields / payment / final-CTA
  // evidence, treat hydration as successful (the timeout was a false negative).
  const hydrationSuccessEvent = [...events]
    .reverse()
    .find((event) => event.step === 'checkout.hydration_wait.success');
  const hydrationTimeoutEvent = [...events]
    .reverse()
    .find((event) => event.step === 'checkout.hydration_wait.timeout');
  const lateActionability =
    hasEvent(events, 'checkout.fields_ready') ||
    hasEvent(events, 'payment.frame_detected') ||
    hasEvent(events, 'checkout.final_payment_ready');
  const checkoutHydrationSuccess = !!hydrationSuccessEvent || lateActionability;
  const exitReasonRaw = hydrationSuccessEvent?.data?.reason;
  const checkoutHydrationExitReason: CheckoutRunMetrics['checkoutHydrationExitReason'] =
    typeof exitReasonRaw === 'string'
      ? (exitReasonRaw as CheckoutRunMetrics['checkoutHydrationExitReason'])
      : hydrationTimeoutEvent && !lateActionability
        ? 'timeout'
        : lateActionability
          ? 'fields_visible'
          : null;

  const fieldsReadyEvent = events.find((event) => event.step === 'checkout.fields_ready');
  const fieldsReadyFilledCount =
    typeof fieldsReadyEvent?.data?.filledCount === 'number'
      ? (fieldsReadyEvent.data.filledCount as number)
      : 0;
  const resolvedLastDetectedState = lastDetectedState(events);
  const checkoutFieldsReady =
    !!fieldsReadyEvent &&
    fieldsReadyFilledCount > 0 &&
    resolvedLastDetectedState !== 'unknown';

  // --- Readiness booleans (computed early so reconciliation can use them) ---
  const paymentFrameDetected = hasEvent(events, 'payment.frame_detected');
  const testPaymentFilled = hasEvent(events, 'payment.test_fill.complete');
  const submitPaymentButtonVisible = hasEvent(events, 'payment.submit_button_visible');
  const finalPaymentReady = hasEvent(events, 'checkout.final_payment_ready');
  const checkoutEntered = hasEvent(events, 'checkout.entered');

  // --- State reconciliation -------------------------------------------------
  // The last state.detected event fires BEFORE the payment-frame / submit-button
  // path completes, so it can be stale (e.g. checkout_empty_or_blocked) even on
  // a fully-successful run. Reconcile from the terminal readiness booleans.
  const reconciledLastDetectedState = reconcileLastDetectedState({
    eventState: resolvedLastDetectedState,
    finalPaymentReady,
    submitPaymentButtonVisible,
    paymentFrameDetected,
    checkoutFieldsReady,
    checkoutEntered,
  });

  const unknownCheckoutDiagnostics = (() => {
    if (reconciledLastDetectedState && reconciledLastDetectedState !== 'unknown') return undefined;
    // Find the most recent diagnostics-bearing event (emitted from checkout-flow.ts
    // when checkout was reached but no fields were fillable, or final detection
    // exhausted retries).
    const diagEvent = [...events].reverse().find(
      (event) =>
        (event.step === 'review.not_reached' ||
          event.step === 'checkout.finalDetection.failedWithDiagnostics') &&
        event.data &&
        typeof event.data.documentTitle === 'string',
    );
    if (!diagEvent) return undefined;
    const d = diagEvent.data ?? {};
    return {
      url: typeof d.url === 'string' ? d.url : '',
      documentTitle: typeof d.documentTitle === 'string' ? d.documentTitle : '',
      bodyTextSample: typeof d.bodyTextSample === 'string' ? d.bodyTextSample : '',
      visibleInputCount: typeof d.visibleInputCount === 'number' ? d.visibleInputCount : 0,
      visibleButtonLabels: Array.isArray(d.visibleButtonLabels) ? (d.visibleButtonLabels as string[]) : [],
      visibleLinkLabels: Array.isArray(d.visibleLinkLabels) ? (d.visibleLinkLabels as string[]) : [],
      iframeCount: typeof d.iframeCount === 'number' ? d.iframeCount : 0,
      iframeSources: Array.isArray(d.iframeSources) ? (d.iframeSources as string[]) : [],
      formCount: typeof d.formCount === 'number' ? d.formCount : 0,
      modalCount: typeof d.modalCount === 'number' ? d.modalCount : 0,
      hasLoadingIndicators: d.hasLoadingIndicators === true,
      hasSigninOrMemberKeywords: d.hasSigninOrMemberKeywords === true,
      hasCartOrSummaryKeywords: d.hasCartOrSummaryKeywords === true,
    };
  })();

  // --- Product resolver (keywords-driven) ----------------------------------
  // Build the metrics block from the resolver events emitted in
  // shopify/product-resolver.ts. Absent when the job already had a productUrl.
  const productResolver: CheckoutRunMetrics['productResolver'] = (() => {
    const startedEvent = events.find((e) => e.step === 'product.resolve.started');
    if (!startedEvent) return undefined;
    const resolvedEvent = [...events].reverse().find((e) => e.step === 'product.resolved');
    const failureEvent = [...events]
      .reverse()
      .find(
        (e) =>
          e.step === 'product.resolve.no_match' ||
          e.step === 'product.resolve.ambiguous' ||
          e.step === 'product.resolve.fetch.failed',
      );
    const fetchEvent = [...events]
      .reverse()
      .find((e) => e.step === 'product.resolve.fetch.completed');
    const baseKeywords =
      (startedEvent.data?.keywords as string[] | undefined) ??
      (resolvedEvent?.data?.keywords as string[] | undefined) ??
      (failureEvent?.data?.keywords as string[] | undefined) ??
      [];
    const baseStoreUrl =
      (startedEvent.data?.storeUrl as string | undefined) ??
      (resolvedEvent?.data?.storeUrl as string | undefined);
    if (resolvedEvent) {
      const d = resolvedEvent.data ?? {};
      return {
        enabled: true,
        resolved: true,
        storeUrl: baseStoreUrl ?? '',
        source:
          (fetchEvent?.data?.source as string | undefined) ?? `${baseStoreUrl ?? ''}/products.json?limit=250`,
        keywords: baseKeywords,
        productUrl: String(d.productUrl ?? ''),
        title: typeof d.title === 'string' ? d.title : '',
        handle: typeof d.handle === 'string' ? d.handle : '',
        vendor: typeof d.vendor === 'string' ? d.vendor : undefined,
        tags: Array.isArray(d.tags) ? (d.tags as string[]) : [],
        matchScore: typeof d.matchScore === 'number' ? d.matchScore : 0,
        matchedTerms: Array.isArray(d.matchedTerms) ? (d.matchedTerms as string[]) : [],
        topCandidates: Array.isArray(d.topCandidates)
          ? (d.topCandidates as Array<{
              title: string;
              handle: string;
              score: number;
              matchedTerms: string[];
            }>)
          : [],
      };
    }
    if (failureEvent) {
      const d = failureEvent.data ?? {};
      return {
        enabled: true,
        resolved: false,
        storeUrl: baseStoreUrl,
        keywords: baseKeywords,
        failureReason:
          failureEvent.step === 'product.resolve.ambiguous'
            ? 'ambiguous'
            : failureEvent.step === 'product.resolve.no_match'
              ? 'no_match'
              : 'fetch_failed',
        message: failureEvent.message,
        topCandidates: Array.isArray(d.topCandidates)
          ? (d.topCandidates as Array<{ title: string; handle: string; score: number }>)
          : undefined,
      };
    }
    return {
      enabled: true,
      resolved: false,
      storeUrl: baseStoreUrl,
      keywords: baseKeywords,
      failureReason: 'incomplete',
      message: 'Resolver started but no terminal event was recorded.',
    };
  })();

  const finalStopReason =
    profileSummary?.finalStopReason ||
    events.find((event) => event.step === 'checkout.final_payment_ready')?.message ||
    readiness.reason;

  const nikeErrorEvent = events.find(e => e.step === 'nike.cart.confirm.error_modal');
  const nikeFailureType = nikeErrorEvent ? 'nike_add_to_bag_error_modal' : undefined;
  const modalTitle = nikeErrorEvent?.data?.modalTitle as string | undefined;
  const modalText = nikeErrorEvent?.data?.modalText as string | undefined;
  const modalButtons = nikeErrorEvent?.data?.modalButtons as string[] | undefined;
  const selectedSize = nikeErrorEvent?.data?.selectedSize as string | undefined;
  const screenshotPath = nikeErrorEvent?.data?.screenshot as string | undefined;

  return {
    jobId: args.jobId,
    status: args.status,
    durationMs: calculateDurationMs(args.startedAt, args.finishedAt),
    failureReason: args.failureReason,
    target: args.target,
    startedAt: args.startedAt,
    finishedAt: args.finishedAt,
    storeUrl: args.storeUrl,
    productUrl: args.productUrl,
    finalUrl: latestUrl(events),
    readinessScore: readiness.score,
    readinessLevel: readiness.level,
    finalStopReason,
    queueOrThrottleDetected: queueMetrics.queueHitCount > 0,
    throttleUrlDetected: queueMetrics.throttleUrlHitCount > 0,
    queueMetrics,
    productLoaded: hasEvent(events, 'product.nav.ok'),
    variantSelected: hasEvent(events, 'variant.select.complete'),
    addToCartConfirmed: hasEvent(events, 'add_to_cart.click') || hasEvent(events, 'confirm.ok'),
    checkoutEntered,
    checkoutHydrationSuccess,
    checkoutHydrationExitReason,
    checkoutFieldsReady,
    paymentFrameDetected,
    testPaymentFilled,
    submitPaymentButtonVisible,
    finalPaymentReady,
    lastDetectedState: reconciledLastDetectedState,
    nikeFailureType,
    modalTitle,
    modalText,
    modalButtons,
    selectedSize,
    screenshotPath,
    productResolver,
    unknownCheckoutDiagnostics,
    durationsMs: {
      productNav: duration(profileSummary, 'product.nav'),
      variantSelect: duration(profileSummary, 'variant.select'),
      addToCart: duration(profileSummary, 'add_to_cart'),
      checkoutEntry: duration(profileSummary, 'checkout.entry'),
      checkoutHydration: duration(profileSummary, 'checkout.hydration'),
      contactFill: duration(profileSummary, 'contact.fill'),
      continueSteps: duration(profileSummary, 'continue.steps'),
      finalDetect: duration(profileSummary, 'review.detect'),
      total: duration(profileSummary, 'job.total') ?? profileSummary?.totalDurationMs,
    },
    counters: {
      adaptiveRetries: profileSummary?.counters?.adaptiveRetries ?? 0,
      failedSelectors: profileSummary?.counters?.failedSelectors ?? 0,
      iframeInteractions: profileSummary?.counters?.iframeInteractions ?? 0,
      domFallbacks: profileSummary?.counters?.domFallbacks ?? 0,
      pressSequentialFallbacks: profileSummary?.counters?.pressSequentialFallbacks ?? 0,
      coveredElementRecoveries: profileSummary?.counters?.coveredElementRecoveries ?? 0,
      coveredElementRecoverySuccesses:
        profileSummary?.counters?.coveredElementRecoverySuccesses ?? 0,
      overlayDismissAttempts: profileSummary?.counters?.overlayDismissAttempts ?? 0,
      overlayDismissSuccesses: profileSummary?.counters?.overlayDismissSuccesses ?? 0,
      addToCartReadyWaits: profileSummary?.counters?.addToCartReadyWaits ?? 0,
      checkoutHydrationRetries: profileSummary?.counters?.checkoutHydrationRetries ?? 0,
      checkoutOverlayDismissals: profileSummary?.counters?.checkoutOverlayDismissals ?? 0,
      checkoutStateDetections: profileSummary?.counters?.checkoutStateDetections ?? 0,
      checkoutUnknownStateCount: profileSummary?.counters?.checkoutUnknownStateCount ?? 0,
      checkoutFinalDetectionRetries:
        profileSummary?.counters?.checkoutFinalDetectionRetries ?? 0,
    },
    events: {
      total: events.length,
      warn: events.filter((event) => event.level === 'warn').length,
      error: events.filter((event) => event.level === 'error').length,
    },
    clicks: args.clicks,
  };
}

const CSV_HEADERS = [
  'jobId',
  'status',
  'target',
  'startedAt',
  'finishedAt',
  'durationMs',
  'failureReason',
  'finalUrl',
  'readinessScore',
  'readinessLevel',
  'queueOrThrottleDetected',
  'throttleUrlDetected',
  'clickCount',
  'successfulClicks',
  'failedClicks',
  'blockedClicks',
  'skippedClicks',
  'avgMsBetweenClicks',
  'minMsBetweenClicks',
  'maxMsBetweenClicks',
];

function csvEscape(value: unknown): string {
  if (value === undefined || value === null) return '';
  const text = Array.isArray(value) ? value.join('|') : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function toCsvRow(metrics: CheckoutRunMetrics): string {
  return [
    metrics.jobId,
    metrics.status,
    metrics.target,
    metrics.startedAt,
    metrics.finishedAt,
    metrics.durationMs,
    metrics.failureReason,
    metrics.finalUrl,
    metrics.readinessScore,
    metrics.readinessLevel,
    metrics.queueOrThrottleDetected,
    metrics.throttleUrlDetected,
    metrics.clicks.summary.totalClicks,
    metrics.clicks.summary.successfulClicks,
    metrics.clicks.summary.failedClicks,
    metrics.clicks.summary.blockedClicks,
    metrics.clicks.summary.skippedClicks,
    metrics.clicks.summary.averageMsBetweenClicks,
    metrics.clicks.summary.minMsBetweenClicks,
    metrics.clicks.summary.maxMsBetweenClicks,
  ]
    .map(csvEscape)
    .join(',');
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let quoted = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        const next = line[i + 1];
        if (next === '"') {
          current += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === ',') {
      fields.push(current);
      current = '';
      continue;
    }

    if (ch === '"') {
      quoted = true;
      continue;
    }

    current += ch;
  }

  fields.push(current);
  return fields;
}

function readRows(csv: string): Map<string, string> {
  const rows = new Map<string, string>();
  const lines = csv.trim().length > 0 ? csv.trim().split(/\r?\n/) : [];
  if (lines.length === 0) return rows;

  const header = lines[0]?.split(',').join(',');
  if (header !== CSV_HEADERS.join(',')) return rows;

  for (const line of lines.slice(1)) {
    const fields = parseCsvLine(line);
    if (fields.length === 0) continue;
    rows.set(fields[0] ?? '', line);
  }

  return rows;
}

export async function writeCheckoutRunMetrics(args: {
  artifactRoot: string;
  metrics: CheckoutRunMetrics;
}): Promise<{ metricsJson: string; metricsCsv: string }> {
  const metricsDir = resolveRunMetricsRoot(args.artifactRoot);
  await mkdir(metricsDir, { recursive: true });

  const jsonPath = path.join(metricsDir, `${args.metrics.jobId}.metrics.json`);
  const csvPath = path.join(metricsDir, 'runs.csv');

  await writeFile(jsonPath, `${JSON.stringify(args.metrics, null, 2)}\n`, 'utf8');

  let existing = '';
  try {
    existing = await readFile(csvPath, 'utf8');
  } catch {
    existing = '';
  }

  const rows = readRows(existing);
  rows.set(args.metrics.jobId, toCsvRow(args.metrics));
  const csvBody = [CSV_HEADERS.join(','), ...rows.values()].join('\n');
  await writeFile(csvPath, `${csvBody}\n`, 'utf8');

  return {
    metricsJson: `run-metrics/${args.metrics.jobId}.metrics.json`,
    metricsCsv: 'run-metrics/runs.csv',
  };
}
