/**
 * Zod schemas — runtime validation derived from the same definitions the types
 * come from. The API gateway validates inbound requests with these; the worker
 * re-validates job input before acting. Contract-first (Rule 13), type-safe (Rule 14).
 */
import { z } from 'zod';
import { CHECKOUT_TARGETS, JOB_TYPES } from './job.js';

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

export const checkoutJobInputSchema = z.object({
  storeUrl: z.string().url('storeUrl must be a valid URL'),
  productUrl: z.string().url('productUrl must be a valid URL').optional(),
  quantity: z.number().int().min(1).max(10).default(1),
  contact: checkoutContactInfoSchema,
  target: z.enum(CHECKOUT_TARGETS).default('reach_review'),
  note: z.string().max(500).optional(),
});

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
