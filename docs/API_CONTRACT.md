# API Contract

The public API surface, served by `api-gateway`. Contract-first: every shape
here is defined in `packages/shared` and validated with Zod at the gateway.

Base URL (dev): `http://localhost:4000`
All requests except `/healthz` require the header `x-api-key: <API_KEY>`.
Every response echoes `x-correlation-id` for tracing.

---

## Error model

Every non-2xx response has this body:

```json
{
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "Request validation failed.",
    "details": [{ "path": "input.contact.email", "message": "Invalid email" }],
    "correlationId": "a1b2c3d4-..."
  }
}
```

`details` is present only for validation errors. Common codes: `UNAUTHORIZED`,
`VALIDATION_FAILED`, `JOB_NOT_FOUND`, `INVALID_TRANSITION`,
`NOT_AWAITING_APPROVAL`, `ALREADY_TERMINAL`, `INTERNAL_ERROR`.

---

## `GET /healthz`

Liveness + readiness. Unauthenticated. `200` when healthy, `503` when degraded.

```json
{
  "status": "ok",
  "service": "api-gateway",
  "version": "0.1.0",
  "checks": { "orchestrator": "ok" }
}
```

---

## `POST /v1/jobs`

Create a checkout-QA job. The job is created and enqueued; it comes back in
`queued` status.

**Request**

```json
{
  "type": "checkout_qa",
  "input": {
    "storeUrl": "https://example-store.myshopify.com",
    "productUrl": "https://example-store.myshopify.com/products/widget",
    "quantity": 1,
    "target": "reach_review",
    "note": "regression check after theme update",
    "contact": {
      "email": "qa-test@example.com",
      "firstName": "QA",
      "lastName": "Tester",
      "address1": "123 Test Street",
      "address2": "",
      "city": "Austin",
      "region": "TX",
      "postalCode": "78701",
      "country": "US",
      "phone": ""
    }
  },
  "correlationId": "optional-uuid-to-group-related-jobs"
}
```

- `productUrl`, `note`, `address2`, `phone`, `correlationId` are optional.
- `quantity` 1–10, defaults to 1.
- `target` is `reach_review` (stop at review, job → `success`) or
  `await_approval` (stop at review, job → `awaiting_approval`). Defaults to
  `reach_review`. There is no "place order" target — see `GUARDRAILS.md`.

**Response** `201`

```json
{ "job": { "jobId": "...", "status": "queued", "events": [...], ... } }
```

---

## `GET /v1/jobs`

List jobs, newest first.

**Query params:** `status`, `type` (`checkout_qa` | `fingerprint_qa`),
`limit` (1–100, default 25), `offset` (default 0).

**Response** `200`

```json
{ "jobs": [ ... ], "total": 42, "limit": 25, "offset": 0 }
```

---

## `GET /v1/jobs/:jobId`

Fetch one job, including its full `events[]` timeline and `artifacts`.

**Response** `200`: `{ "job": { ... } }` — or `404` `JOB_NOT_FOUND`.

---

## `POST /v1/jobs/:jobId/approve`

The human-in-the-loop confirmation. Valid only for a job in `awaiting_approval`.

**Request**

```json
{ "confirmPlaceOrder": true, "approvedBy": "Jane (QA lead)" }
```

`confirmPlaceOrder` must be the literal `true`. `approvedBy` is recorded in the
job's event log for audit.

**Response** `200`: `{ "job": { ... } }` — the approval is recorded as a job
event. Errors: `404 JOB_NOT_FOUND`, `409 NOT_AWAITING_APPROVAL`.

> See `GUARDRAILS.md` for what approval does and does not authorize in the MVP.

---

## `POST /v1/jobs/:jobId/cancel`

Request cancellation. A `pending`/`queued` job is cancelled immediately; a
`running` job is signalled to stop at its next safe checkpoint.

**Response** `200`: `{ "job": { ... } }`. Errors: `404 JOB_NOT_FOUND`,
`409 ALREADY_TERMINAL`.

---

## The `Job` object

```ts
{
  jobId: string;
  correlationId: string;
  type: "checkout_qa" | "fingerprint_qa";
  status: "pending" | "queued" | "running"
        | "awaiting_approval" | "success" | "failed" | "cancelled";
  input: CheckoutJobInput | FingerprintJobInput;
  artifacts: { dir: string; screenshots: string[]; tracePath?: string } | null;
  events: Array<{
    ts: string;            // ISO-8601
    step: string;          // e.g. "verify.ok", "act.click", "review.reached"
    level: "info" | "warn" | "error";
    message: string;
    data?: Record<string, unknown>;
  }>;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}
```

The authoritative definition is `packages/shared/src/job.ts`. If you change it
there, this doc and every consumer update together.

---

## Internal API (not public)

`orchestrator-service` exposes `/internal/*` for the gateway and workers
(`POST /internal/jobs`, `GET /internal/jobs`, `GET /internal/jobs/:id`,
`POST /internal/jobs/:id/approve`, `POST /internal/jobs/:id/cancel`,
`POST /internal/jobs/:id/worker-update`). These must not be exposed publicly —
in production put them on a private network segment or behind a service token.
