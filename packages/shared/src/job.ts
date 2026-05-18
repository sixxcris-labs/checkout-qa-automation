/**
 * Job lifecycle domain types.
 *
 * Every checkout-QA or fingerprint task is a `Job`. A job carries a `jobId`, a
 * `correlationId` (groups related jobs / lets you trace one request end to end),
 * a status, an artifact path, and an append-only event log.
 *
 * This file is the SINGLE SOURCE OF TRUTH for the job shape. The API, orchestrator,
 * worker, and web app all import from here. Do not redefine these elsewhere.
 */

/** What kind of automation a job performs. */
export const JOB_TYPES = ['checkout_qa', 'fingerprint_qa'] as const;
export type JobType = (typeof JOB_TYPES)[number];

/**
 * Job status machine.
 *
 *   pending ──▶ queued ──▶ running ──┬─▶ awaiting_approval ──▶ success
 *                                    ├─▶ success            (when target = reach_review)
 *                                    ├─▶ failed
 *                                    └─▶ cancelled
 *
 * `awaiting_approval` is the critical guardrail state: the worker reached the final
 * review page and is holding. It will NOT place the order without an explicit
 * human approval call. See docs/GUARDRAILS.md.
 */
export const JOB_STATUSES = [
  'pending',
  'queued',
  'running',
  'awaiting_approval',
  'success',
  'failed',
  'cancelled',
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** Terminal statuses — a job in one of these will not change again. */
export const TERMINAL_STATUSES: readonly JobStatus[] = [
  'success',
  'failed',
  'cancelled',
] as const;

export function isTerminal(status: JobStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

/**
 * How far the worker should go when the checkout flow is not explicitly told
 * to simulate the final payment step.
 *  - `reach_review`  : navigate to the final review page and stop. Job ends `success`.
 *  - `await_approval`: reach the review page and pause as `awaiting_approval` so a
 *                      human can optionally review the final payment screen.
 *
 * Legacy `completeCheckout` is kept only for compatibility with older jobs.
 * The worker no longer clicks the final payment button; instead the final
 * payment screen is filled and held for review.
 */
export const CHECKOUT_TARGETS = ['reach_review', 'await_approval'] as const;
export type CheckoutTarget = (typeof CHECKOUT_TARGETS)[number];

export const VARIANT_MODES = ['auto_available', 'override'] as const;
export type VariantMode = (typeof VARIANT_MODES)[number];

export const PAYMENT_MODES = ['none', 'test_simulation'] as const;
export type PaymentMode = (typeof PAYMENT_MODES)[number];

export const DEFAULT_TEST_PAYMENT_PROFILE = {
  cardNumber: '4242424242424242',
  nameOnCard: 'Bogus Gateway',
  expMonth: '12',
  expYear: '30',
  cvv: '111',
  testOnly: true,
} as const;

export function shouldSimulateFullCheckout(
  input: Pick<CheckoutJobInput, 'paymentMode' | 'testPaymentProfile' | 'completeCheckout'>,
): boolean {
  return (
    input.completeCheckout === true ||
    (input.paymentMode === 'test_simulation' && input.testPaymentProfile?.testOnly === true)
  );
}

/** A single step / event in a job's timeline. Append-only. */
export interface JobEvent {
  /** ISO-8601 timestamp. */
  ts: string;
  /** Short machine-readable step name, e.g. "cart.add", "checkout.fill_email". */
  step: string;
  /** "info" | "warn" | "error" — drives UI coloring. */
  level: 'info' | 'warn' | 'error';
  /** Human-readable message. */
  message: string;
  /** Optional structured detail (selector used, URL, timing, etc.). */
  data?: Record<string, unknown>;
}

/** Artifacts captured during a run (screenshots, HTML dumps, Playwright trace). */
export interface JobArtifacts {
  /** Directory (relative to ARTIFACT_DIR) holding this job's files. */
  dir: string;
  /** Screenshot file names captured at key steps. */
  screenshots: string[];
  /** Optional Playwright trace zip file name. */
  tracePath?: string;
  /**
   * Debug/event log file names (e.g. `debug.log`, `debug.jsonl`). Written
   * line-by-line as the run progresses so failed or crashed jobs still have
   * a partial trace of what the worker saw.
   */
  logs?: string[];
}

/** The full job record as stored in Postgres and returned by the API. */
export interface Job {
  jobId: string;
  correlationId: string;
  type: JobType;
  status: JobStatus;
  /** The original request payload (validated). See schemas.ts. */
  input: CheckoutJobInput | FingerprintJobInput;
  /** Populated as the run progresses. */
  artifacts: JobArtifacts | null;
  /** Append-only event log. */
  events: JobEvent[];
  /** Set when status becomes `failed`. */
  error: string | null;
  createdAt: string;
  updatedAt: string;
  /** Set when the job enters a terminal status. */
  finishedAt: string | null;
}

/* ------------------------------------------------------------------------- */
/* Input payloads                                                            */
/* ------------------------------------------------------------------------- */

/**
 * Test data used to fill the checkout form.
 *
 * NOTE: This is intended for TEST data or data the store owner explicitly provides
 * for QA of their own store. Real payment card numbers are never accepted by this
 * field set — the worker stops before payment is required. See docs/GUARDRAILS.md.
 */
export interface CheckoutContactInfo {
  email: string;
  firstName: string;
  lastName: string;
  address1: string;
  address2?: string;
  city: string;
  /** State / province. */
  region: string;
  postalCode: string;
  /** ISO 3166-1 alpha-2, e.g. "US". */
  country: string;
  phone?: string;
}

export interface CheckoutJobInput {
  /** Store URL or a direct product URL to start from. */
  storeUrl: string;
  /** Optional explicit product URL if `storeUrl` is just the store root. */
  productUrl?: string;
  /** Keywords used by the Shopify product resolver when productUrl is absent. */
  keywords?: string[];
  /** Optional scoring filters for the product resolver. */
  productMatch?: {
    include?: string[];
    exclude?: string[];
    preferredVendor?: string;
    preferredTags?: string[];
    minScore?: number;
    maxCandidates?: number;
  };
  /** Quantity to add to cart. */
  quantity: number;
  /** Product variant behavior. Defaults to checkout with the default/available variant. */
  variantMode: VariantMode;
  /** Optional requested Shopify option values, e.g. { Size: "Large", Color: "Black" }. */
  variantOptions?: Record<string, string>;
  /** Payment behavior. Defaults to no payment-field simulation. */
  paymentMode: PaymentMode;
  /** Sandbox/test card details used only when paymentMode = test_simulation. */
  testPaymentProfile?: {
    cardNumber: string;
    nameOnCard: string;
    expMonth: string;
    expYear: string;
    cvv: string;
    testOnly: true;
  };
  /** Test contact / shipping info to fill into the checkout form. */
  contact: CheckoutContactInfo;
  /** How far to go. Defaults to `reach_review`. Kept for backwards compatibility. */
  target: CheckoutTarget;
  /**
   * Legacy compatibility flag. The worker no longer clicks the final payment
   * button; it treats this flag the same as a simulated test-payment run.
   */
  completeCheckout?: boolean;
  /**
   * Legacy compatibility flag. The worker now runs jobs in visible Chromium by
   * default regardless of this field.
   */
  liveView?: boolean;
  /**
   * Per-job toggle: when true, the worker launches a visible Chromium window
   * for this job. WORKER_HEADLESS=true on the worker still wins unless
   * WORKER_LIVE_VIEW_HEADED=true is also set — see worker config + the
   * resolveHeadedDecision helper.
   */
  visibleBrowser?: boolean;
  /**
   * Legacy compatibility flag. The worker now captures screenshots + trace by
   * default regardless of this field.
   */
  captureArtifacts?: boolean;
  /** Optional free-text note shown in the dashboard. */
  note?: string;
}

export interface FingerprintJobInput {
  /** URL of a fingerprint-reporting test page to load. */
  testUrl: string;
  /** Named persona/profile to test. */
  persona: string;
}

/* ------------------------------------------------------------------------- */
/* Queue message                                                             */
/* ------------------------------------------------------------------------- */

/** What the orchestrator pushes onto Redis for workers to consume. */
export interface QueuedJobMessage {
  jobId: string;
  correlationId: string;
  type: JobType;
  /** When this message was enqueued (ISO-8601). */
  enqueuedAt: string;
  /** Incremented each time the job is retried. */
  attempt: number;
}

/** Name of the Redis list / BullMQ queue jobs are pushed to. */
export const JOB_QUEUE_NAME = 'checkout-qa:jobs';
