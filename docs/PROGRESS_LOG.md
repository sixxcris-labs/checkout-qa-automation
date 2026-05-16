# Progress Log

Append-only record of what was built, decided, and left open. New work sessions
should read this and `ARCHITECTURE.md` before changing anything (blueprint
Rule 17).

---

## 2026-05-14 — Initial skeleton

### Analyzed
- The blueprint (`FRONT_AND_BACKEND_DEV.md`) plus the checkout-automation
  description. Chose to build the **legitimate MVP**: a Checkout QA Automation
  tool that stops at the review page — explicitly *not* a purchasing bot.

### Decisions made
- **Monorepo, npm workspaces, TypeScript everywhere.** ADR-0001.
- **Service split:** stateless `api-gateway`, stateful `orchestrator-service`
  (owns the job status machine), stateless `worker-service` (Playwright). ADR-0001.
- **Queue:** Redis-list reliable-queue for the MVP; `QueuedJobMessage` contract
  kept stable so a BullMQ/RabbitMQ upgrade is localized. ADR-0002.
- **Playwright** over Puppeteer/Selenium — first-class `frameLocator()` for
  cross-origin payment iframes, better auto-waiting, built-in tracing.
- **Postgres** with `TEXT + CHECK` for the status enum (cheap to extend) and
  `JSONB` for the flexible `input` / append-only `events` payloads.
- **Guardrails encoded in code, not just docs** — see `GUARDRAILS.md`. No
  `place_order` job target exists; no status-machine transition places an order
  without the explicit, audited approval path.

### Built (this session)
- Root tooling: workspaces `package.json`, `tsconfig.base.json`, `.env.example`,
  `.gitignore`, `.editorconfig`, shared ESLint config, `docker-compose.yml`,
  `.vscode/` (extensions, settings, debug launch configs), CI workflow.
- `packages/shared` — job lifecycle types + status machine constants, Zod
  schemas, API contract types, barrel export, smoke tests.
- `db` — `001_init.sql` (jobs table, indexes, `updated_at` trigger), README.
- `scripts/migrate.mjs` — forward-only, idempotent migration runner.
- `services/api-gateway` — config, logger, orchestrator HTTP client, middleware
  (correlationId / API-key auth / error handler / 404), `/v1/jobs` routes,
  `/healthz`, app builder, entrypoint, Dockerfile, smoke test.
- `services/orchestrator-service` — config, logger, Postgres pool, Redis
  connection, job repository, Redis-list queue producer, **job-service (status
  machine + approval guardrail)**, internal routes, `/healthz`, app builder,
  entrypoint, Dockerfile, status-machine tests.
- `services/worker-service` — config, logger, orchestrator callback client,
  **`safe-action.ts` (Find→Verify→Act→Confirm)**, browser lifecycle, artifact
  collector, Shopify selectors / payment-iframe handling / checkout flow,
  job runner (timeout + cancellation + guardrail), reliable-queue consumer,
  entrypoint, Playwright-based Dockerfile, safe-action tests.
- `services/stealth-service` — documented placeholder only.
- `web` — Vite + React + TS dashboard: typed API client, polling hook,
  StatusPill / NewJobForm / JobList / JobDetail components, App shell, styles.
- `docs` — `ARCHITECTURE.md`, `API_CONTRACT.md`, `GUARDRAILS.md`, this log,
  ADR-0001, ADR-0002.

### State
Compiles and wires together. The job lifecycle and the Find→Verify→Act→Confirm
primitive are implemented. Shopify selectors, payment-iframe handling, and the
web UI are deliberately minimal starting points marked with `TODO:`.

### Open questions / next steps
- [ ] **Auth.** API-key is a dev placeholder — design real auth (OIDC/JWT,
      per-tenant keys, rate limiting) before any non-local deployment.
- [ ] **Artifacts.** Currently written to the worker's local `ARTIFACT_DIR`.
      Need object storage (S3-compatible) + signed URLs so the dashboard can
      show screenshots inline. The `JobArtifacts` contract already fits this.
- [ ] **Selectors.** `shopify/selectors.ts` lists are a first pass. Expand
      against real development stores; note which themes each entry covers.
- [ ] **E2E tests.** Add a Playwright E2E suite against a disposable Shopify
      development store; run the full `docker-compose` stack in CI.
- [ ] **Queue upgrade.** Move to BullMQ when retries-with-backoff / delayed jobs
      / priorities / a queue UI are needed (ADR-0002).
- [ ] **Live updates.** Dashboard polls every 3s; upgrade to SSE/websockets
      (`JobStatusEvent` type already exists).
- [ ] **Reaper.** Add a process that re-queues jobs stranded in a dead worker's
      Redis processing list.
- [ ] **`fingerprint_qa`.** Job type exists in shared + DB; worker rejects it.
      Implement alongside `stealth-service` if/when persona QA is in scope.
- [ ] **Observability.** Central log shipping + metrics (throughput, duration,
      pass/fail rate, queue depth) + real tracing.
