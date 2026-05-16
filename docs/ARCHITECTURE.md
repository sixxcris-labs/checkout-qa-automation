# Architecture — Checkout QA Automation

> Audience: anyone picking this repo up. This is the written overview the
> blueprint's "Architecture-Before-Code" rule calls for. Keep it in sync as the
> system changes.

---

## 1. Purpose & scope

**What it is.** A QA / RPA tool that drives a real browser through an
e-commerce store's checkout flow — product → cart → checkout → fill fields →
**final review page** — and stops there. It captures screenshots, a full event
timeline, and errors so a store owner or QA team can verify their checkout
actually works.

**What it is not.** It is not a purchasing bot. It does not bypass queues,
captchas, anti-bot systems, rate limits, or purchase limits, and it never places
an order without an explicit, recorded human approval. The reasoning and the
hard rules are in [`GUARDRAILS.md`](GUARDRAILS.md).

**Core users.** Shopify store owners, e-commerce agencies, QA teams, small
brands, CRO consultants.

**Core user journey.**

1. User submits a store URL + test checkout data in the dashboard.
2. System runs the checkout flow in an isolated browser.
3. User reviews status, screenshots, and the event timeline.
4. (Optional) For `await_approval` jobs, a human explicitly approves before
   anything further would happen.

---

## 2. System context

```
        ┌───────────┐
        │  Browser  │  QA engineer / store owner
        │ dashboard │
        └─────┬─────┘
              │ HTTPS (REST + x-api-key)
              ▼
        ┌───────────────┐
        │  api-gateway  │  stateless edge: auth, validation, routing
        └─────┬─────────┘
              │ internal HTTP
              ▼
     ┌───────────────────┐        ┌────────────┐
     │ orchestrator-svc  │◄──────►│  Postgres  │  jobs + event log
     │ jobs, status m/c, │        └────────────┘
     │ queue producer    │        ┌────────────┐
     └─────────┬─────────┘───────►│   Redis    │  job queue
               │                 └─────┬──────┘
               │ internal HTTP         │ BRPOPLPUSH
               │ (worker-update)       ▼
               │              ┌──────────────────┐
               └──────────────┤  worker-service  │  Playwright automation
                              │  (×N replicas)   │  Find→Verify→Act→Confirm
                              └────────┬─────────┘
                                       │ launches
                                       ▼
                                ┌──────────────┐
                                │  Chromium    │  one context per job
                                └──────────────┘
                                       │ visits
                                       ▼
                                e-commerce store
```

`stealth-service` is a documented placeholder (persona/fingerprint QA) — see
`services/stealth-service/README.md`. It is not part of the MVP.

---

## 3. Components

| Component              | Responsibility                                                                 | State |
|------------------------|---------------------------------------------------------------------------------|-------|
| `web`                  | Dashboard: create jobs, watch status, review artifacts.                         | none  |
| `api-gateway`          | Public REST API. CORS, API-key auth, request validation, forwards to orchestrator. | none  |
| `orchestrator-service` | Owns the job status machine. Creates jobs, persists them, produces queue messages, applies worker updates, enforces the approval guardrail. | Postgres + Redis |
| `worker-service`       | Consumes the queue. Runs Playwright. Implements Find→Verify→Act→Confirm and the Shopify flow. Reports status back. Scales horizontally. | none (browser is ephemeral) |
| `packages/shared`      | Single source of truth: job types, status machine constants, Zod schemas, API contract types. | n/a |
| Postgres               | `jobs` table — job records + append-only event log.                             | —     |
| Redis                  | Job queue (reliable-queue pattern) + worker coordination.                       | —     |

**Why these boundaries.** The gateway is a thin stateless edge so it can scale
and be hardened independently; all job state sits behind the orchestrator so
there is exactly one writer of the status machine; workers are stateless and
disposable so we can run 1 or 100 of them. See
[`adr/0001-monorepo-and-service-split.md`](adr/0001-monorepo-and-service-split.md).

---

## 4. Data flow — a checkout QA job

```
1. POST /v1/jobs                 web → api-gateway
2. validate (Zod) + forward      api-gateway → orchestrator
3. INSERT job (status=pending)   orchestrator → Postgres
4. status → queued, LPUSH        orchestrator → Postgres + Redis
5. BRPOPLPUSH job message        worker ← Redis
6. GET job input                 worker → orchestrator → Postgres
7. status → running              worker → orchestrator → Postgres
8. launch browser, run flow      worker → Chromium → store
   - each step: Find→Verify→Act→Confirm, emit JobEvent
   - checkpoints: screenshot to ARTIFACT_DIR
9. reach review page → STOP
10. status → success | awaiting_approval | failed | cancelled
    + events + artifacts         worker → orchestrator → Postgres
11. dashboard polls GET /v1/jobs every 3s and renders the update
```

The `correlationId` is attached at step 1 (or generated) and threaded through
every hop and every log line, so one request is traceable end to end.

---

## 5. The job lifecycle (status machine)

Defined authoritatively in `packages/shared/src/job.ts` and enforced in
`orchestrator-service/src/lib/job-service.ts` (`ALLOWED_TRANSITIONS`).

```
pending ──▶ queued ──▶ running ──┬──▶ awaiting_approval ──▶ success
                                 │                     └──▶ cancelled
                                 ├──▶ success     (target = reach_review)
                                 ├──▶ failed
                                 └──▶ cancelled
```

`awaiting_approval` is the guardrail state. The only transition out of it toward
order placement goes through the explicit, audited `approveJob()` path. There is
no auto-approval transition anywhere in the machine.

Every job carries: `jobId`, `correlationId`, `status`, `input`, `artifacts`,
an append-only `events[]` timeline, `error`, and timestamps.

---

## 6. The RPA primitive — Find → Verify → Act → Confirm

`worker-service/src/automation/safe-action.ts`. The rule: **never click
blindly.** Before acting on any element the worker verifies four gates:

1. **exists** — the locator resolves to a DOM node
2. **visible** — rendered, non-zero box, not `display:none`
3. **not covered** — hit-testing the element's centre point returns the element
   itself (or a descendant), not an overlay/banner/sticky header
4. **enabled** — not `disabled` / not `aria-disabled`

Only then **Act** (`click` / `fill`). Then **Confirm** a post-condition (URL
changed, value read back, expected element appeared) so a silent no-op is caught
rather than mistaken for success. Every gate and action emits a `JobEvent`, so
the dashboard timeline is a literal audit trail of what the bot saw and did.

`findFirstVisible()` handles the reality that storefronts vary: targets are
ranked selector lists, not single brittle selectors.

---

## 7. Shopify specifics

`worker-service/src/shopify/`.

- **Two checkout flavours.** Legacy checkout (`/checkout`, `id="checkout_..."`
  fields) and Checkout Next (`/checkouts/cn/`, `name="..."` fields). The selector
  lists in `selectors.ts` cover both; add to the lists as you encounter themes
  they miss.
- **Payment iframes.** Card fields live in **cross-origin iframes**.
  `contentFrame()` cannot reach into them — you must use Playwright's
  `frameLocator()`. `payment-iframe.ts` documents this and provides detection +
  (guarded, sandbox-only) field locators. The MVP flow stops *before* payment
  and never enters card data.
- **Review-page detection.** `REVIEW_PAGE_MARKERS` is the stop signal. When a
  marker is visible, the flow locates (but never clicks) the place-order button
  to confirm the page rendered, then returns control to the runner.

---

## 8. Worker scaling

Workers are stateless queue consumers. To scale, run more of them:

```bash
docker compose up --scale worker-service=20
```

Each worker process runs up to `WORKER_CONCURRENCY` jobs at once, each in its own
browser context. The blueprint's "20–100 workers" target is a deployment
concern, not a code change — the reliable-queue pattern (BRPOPLPUSH into a
per-worker processing list) means a crashed worker's in-flight job can be
recovered rather than lost.

**Bottlenecks to watch:** Postgres connection count (workers report via the
orchestrator, which pools), Redis throughput (fine well past 100 workers for
this message rate), and host CPU/RAM (Chromium is the heavy part — size
worker hosts by `WORKER_CONCURRENCY × ~300–500 MB`).

---

## 9. Cross-cutting concerns

**Security.** API-key auth at the gateway (MVP — replace with OIDC/JWT, per-tenant
keys, and rate limiting before production). Zod validation at the gateway *and*
re-validation in the worker (defence in depth). Secrets only via env / `.env`
(git-ignored), never in source. Logs redact PII-ish fields (`pino` `redact`).
Internal routes (`/internal/*`) must sit on a private network segment or carry a
service token in production. The worker identifies honestly as automation and
does not evade bot detection.

**Observability.** Structured JSON logs (`pino`) on every service, keyed by
`correlationId`. `/healthz` on the gateway and orchestrator reports dependency
health and queue depth. The per-job `events[]` timeline is application-level
tracing. *Next:* ship logs to a central store; add metrics (job throughput,
duration, pass/fail rate, queue depth) and real tracing.

**Performance.** The gateway and orchestrator are I/O-bound and cheap. The
worker is the cost centre (Chromium). Per-job hard timeout (`WORKER_JOB_TIMEOUT_MS`)
caps runaway runs. Indexes on `jobs(status)`, `jobs(correlation_id)`,
`jobs(created_at)` keep the dashboard queries fast.

**Environments.** `NODE_ENV` = development | staging | production. All config is
env-driven (`.env.example` is the template). `docker-compose.yml` is the local
full stack; staging/prod would be the same images with real managed Postgres +
Redis.

---

## 10. Technology choices & trade-offs

| Decision | Chosen | Alternatives considered | Why |
|----------|--------|------------------------|-----|
| Repo layout | npm-workspaces monorepo | polyrepo | One PR spans shared types + services; simpler for a small team. See ADR-0001. |
| Language | TypeScript everywhere | mixed | Shared types across front + back from one definition (blueprint Rule 14). |
| Browser automation | Playwright | Puppeteer, Selenium | First-class `frameLocator()` for payment iframes; better auto-waiting; tracing. |
| Queue (MVP) | Redis list (reliable-queue) | BullMQ, RabbitMQ, SQS | Minimal moving parts to start. The `QueuedJobMessage` contract is stable, so upgrading is a localized change — see ADR-0002. |
| API style | REST + JSON | GraphQL | Small, well-defined surface; no complex client-driven querying needed. |
| DB | Postgres | MongoDB | Strong schema + JSONB for the flexible `input`/`events` payloads; transactions for the status machine. |
| Job state ownership | orchestrator only | each service writes | One writer of the status machine = no races on transitions. |
| Web data freshness | polling (3s) | SSE / websockets | Simplest thing that works; `JobStatusEvent` type already exists for the upgrade. |

---

## 11. Testing strategy

- **Shared** — `node:test` unit tests for schemas + status helpers.
- **Orchestrator** — unit tests for the status machine transition rules
  (pure logic, no DB). *Next:* integration tests against a throwaway Postgres.
- **API gateway** — smoke test that the app builds; *next:* `supertest` route
  tests with a mocked orchestrator client.
- **Worker** — unit tests for `safe-action` pure helpers. The
  verify/click/flow paths need a real browser → *next:* a Playwright E2E suite
  pointed at a disposable test Shopify store (a development store).
- **End-to-end** — *next:* spin the whole `docker-compose` stack in CI and run
  one real checkout-QA job against a development store.

CI (`.github/workflows/ci.yml`) currently runs install → build → lint → test
across all workspaces.

---

## 12. Incremental path (MVP → more)

1. **MVP (this skeleton).** Checkout QA for Shopify: reach the review page,
   capture artifacts, stop. Polling dashboard. Single-node `docker-compose`.
2. **Harden.** Real auth (OIDC/JWT, per-tenant keys), rate limiting, object
   storage for artifacts + signed URLs, central logs + metrics.
3. **Queue upgrade.** Swap the Redis list for BullMQ — retries with backoff,
   delayed jobs, priorities, a queue UI. Only `job-queue.ts` +
   `queue-consumer.ts` change.
4. **Breadth.** More platforms beyond Shopify (the `shopify/` folder becomes one
   of several `platforms/`); the `fingerprint_qa` job type + `stealth-service`
   for persona QA.
5. **Scale-out.** Move off `docker-compose` to a real orchestrator; autoscale
   workers on queue depth.

Each step keeps the system deployable — nothing here requires a rewrite.
