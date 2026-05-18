/**
 * Zod schemas — runtime validation derived from the same definitions the types
 * come from. The API gateway validates inbound requests with these; the worker
 * re-validates job input before acting. Contract-first (Rule 13), type-safe (Rule 14).
 */
import { z } from 'zod';
import {
  CHECKOUT_TARGETS,
  DEFAULT_TEST_PAYMENT_PROFILE,
  JOB_TYPES,
  PAYMENT_MODES,
  VARIANT_MODES,
} from './job.js';

/** ISO 3166-1 alpha-2 country code. */
const countryCode = z
  .string()
  .length(2, 'country must be a 2-letter ISO code')
  .regex(/^[A-Za-z]{2}$/, 'country must be letters only')
  .transform((s) => s.toUpperCase());

export const checkoutContactInfoSchema = z.object({
  email: z.string().email(),
  firstName: z.string().min(1).max(100),
  lastName: z.string().min(1).max(100),
  address1: z.string().min(1).max(200),
  address2: z.string().max(200).optional(),
  city: z.string().min(1).max(120),
  region: z.string().min(1).max(120),
  postalCode: z.string().min(1).max(20),
  country: countryCode,
  phone: z.string().max(40).optional(),
});

export const testPaymentProfileSchema = z.object({
  cardNumber: z.string().min(1).max(32),
  nameOnCard: z.string().min(1).max(120),
  expMonth: z.string().regex(/^\d{2}$/, 'expMonth must be MM'),
  expYear: z.string().regex(/^\d{2}$/, 'expYear must be YY'),
  cvv: z.string().min(1).max(8),
  testOnly: z.literal(true),
});

function assertPublicHttpUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol)) return false;
    const host = url.hostname.toLowerCase();
    return !(
      host === 'localhost' ||
      host.endsWith('.local') ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      host === '0.0.0.0' ||
      host === '::1'
    );
  } catch {
    return false;
  }
}

function normalizeCheckoutJobInput(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;

  const candidate = input as Record<string, unknown>;
  return {
    ...candidate,
    captureArtifacts: true,
    testPaymentProfile:
      candidate.paymentMode === 'test_simulation' && !candidate.testPaymentProfile
        ? DEFAULT_TEST_PAYMENT_PROFILE
        : candidate.testPaymentProfile,
  };
}

export const checkoutJobInputSchema = z.preprocess(
  normalizeCheckoutJobInput,
  z
    .object({
      storeUrl: z.string().url('storeUrl must be a valid URL').refine(assertPublicHttpUrl, { message: 'storeUrl must be a public http/https URL' }),
      productUrl: z.string().url('productUrl must be a valid URL').refine(assertPublicHttpUrl, { message: 'productUrl must be a public http/https URL' }).optional(),
      /** Keyword tokens used by the product resolver when productUrl is absent. */
      keywords: z.array(z.string().min(1).max(120)).max(20).optional(),
      /** Optional filters that constrain or reject scoring candidates. */
      productMatch: z
        .object({
          include: z.array(z.string().min(1).max(120)).max(20).optional(),
          exclude: z.array(z.string().min(1).max(120)).max(20).optional(),
          preferredVendor: z.string().min(1).max(120).optional(),
          preferredTags: z.array(z.string().min(1).max(120)).max(20).optional(),
          minScore: z.number().min(0).max(1).optional(),
          maxCandidates: z.number().int().min(1).max(50).optional(),
        })
        .optional(),
      quantity: z.number().int().min(1).max(10).default(1),
      variantMode: z.enum(VARIANT_MODES).default('auto_available'),
      variantOptions: z.record(z.string().min(1), z.string().min(1)).optional(),
      paymentMode: z.enum(PAYMENT_MODES).default('none'),
      testPaymentProfile: testPaymentProfileSchema.optional(),
      contact: checkoutContactInfoSchema,
      target: z.enum(CHECKOUT_TARGETS).default('reach_review'),
      completeCheckout: z.boolean().default(false),
      liveView: z.boolean().default(false),
      visibleBrowser: z.boolean().default(false),
      captureArtifacts: z.boolean().default(true),
      note: z.string().max(500).optional(),
    })
    .superRefine((input, ctx) => {
      if (input.paymentMode === 'none' && input.testPaymentProfile) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['testPaymentProfile'],
          message: 'testPaymentProfile is allowed only when paymentMode is test_simulation',
        });
      }
      if (input.paymentMode === 'test_simulation' && !input.testPaymentProfile) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['testPaymentProfile'],
          message: 'testPaymentProfile is required when paymentMode is test_simulation',
        });
      }
      if (input.variantMode === 'auto_available' && input.variantOptions) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['variantOptions'],
          message: 'variantOptions is allowed only when variantMode is override',
        });
      }
      if (input.completeCheckout && input.paymentMode !== 'test_simulation') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['completeCheckout'],
          message: 'completeCheckout requires paymentMode = test_simulation with a sandbox card',
        });
      }
      if (input.completeCheckout && input.testPaymentProfile && input.testPaymentProfile.testOnly !== true) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['testPaymentProfile', 'testOnly'],
          message: 'completeCheckout requires testPaymentProfile.testOnly === true',
        });
      }
      if (!input.productUrl && (!input.keywords || input.keywords.length === 0)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['productUrl'],
          message: 'either productUrl or keywords is required',
        });
      }
    }),
);

export const fingerprintJobInputSchema = z.object({
  testUrl: z.string().url(),
  persona: z.string().min(1).max(100),
});

/**
 * Discriminated union for the create-job request body.
 * `type` selects which input shape is required.
 */
export const createJobRequestSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('checkout_qa'),
    input: checkoutJobInputSchema,
    /** Optional client-supplied correlationId to group related jobs. */
    correlationId: z.string().uuid().optional(),
  }),
  z.object({
    type: z.literal('fingerprint_qa'),
    input: fingerprintJobInputSchema,
    correlationId: z.string().uuid().optional(),
  }),
]);

export type CreateJobRequest = z.infer<typeof createJobRequestSchema>;

/** Body for the approve-placement endpoint (the explicit human confirmation step). */
export const approveJobRequestSchema = z.object({
  /** Must be exactly true. Forces an intentional, explicit confirmation. */
  confirmPlaceOrder: z.literal(true),
  /** Who approved — recorded in the job event log for audit. */
  approvedBy: z.string().min(1).max(200),
});

export type ApproveJobRequest = z.infer<typeof approveJobRequestSchema>;

/** Query params for listing jobs. */
export const listJobsQuerySchema = z.object({
  status: z.string().optional(),
  type: z.enum(JOB_TYPES).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
});

export type ListJobsQuery = z.infer<typeof listJobsQuerySchema>;
