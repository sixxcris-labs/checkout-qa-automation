# Checkout QA Automation

An **AI-assisted checkout QA / RPA tool** for e-commerce stores. It drives a real browser
through a store's product → cart → checkout flow, fills checkout fields with test or
customer-provided data, and **stops at the final review page**. It never places an order
without explicit human approval.

Built for Shopify store owners, e-commerce agencies, QA teams, small brands, and CRO
consultants who need to repeatedly verify that their checkout works.

> **This is a QA tool, not a purchasing bot.** See [`docs/GUARDRAILS.md`](docs/GUARDRAILS.md).
> It does not bypass queues, captchas, anti-bot systems, or retailer protections, and it
> does not auto-purchase limited products.

---

## What's in this repo

This is a **monorepo** (npm workspaces) with four runnable services, one shared package,
and one web app:

```
checkout-qa-automation/
├── web/                      React + Vite dashboard (start jobs, watch status, view artifacts)
├── services/
│   ├── api-gateway/          Public REST API. Auth, validation, request routing.
│   ├── orchestrator-service/ Creates jobs, tracks status, manages the queue.
│   └── worker-service/       Runs Playwright browser automation. Find → Verify → Act → Confirm.
│   └── stealth-service/      (placeholder) Browser persona/fingerprint QA testing.
├── packages/
│   └── shared/               Shared TypeScript types, job contracts, Zod schemas.
├── db/                       SQL migrations (Postgres).
├── docs/                     Architecture, API contract, guardrails, ADRs, progress log.
└── scripts/                  Dev helper scripts.
```

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the full design, data flows,
diagrams, trade-offs, and the MVP → scale path.

---

## Quick start

### Prerequisites

- **Node.js 20+** and npm 10+
- **Docker** + Docker Compose (for Postgres and Redis)
- ~2 GB free disk for the Playwright Chromium download

### 1. Install

```bash
npm install
```

### 2. Start infrastructure (Postgres + Redis)

```bash
docker compose up -d postgres redis
```

### 3. Configure environment

```bash
cp .env.example .env
# edit .env if you changed any ports — defaults work out of the box
```

### 4. Run database migrations

```bash
npm run db:migrate
```

### 5. Install the Playwright browser (one time)

```bash
npm run playwright:install
```

### 6. Run everything in dev mode

```bash
npm run dev
```

This starts, concurrently:

| Service              | URL / Port                  |
|----------------------|-----------------------------|
| Web dashboard        | http://localhost:5173       |
| API gateway          | http://localhost:4000       |
| Orchestrator service | http://localhost:4001       |
| Worker service       | (no HTTP port; queue consumer) |

Open **http://localhost:5173** and start a QA checkout job.

### Run the whole stack in containers instead

```bash
docker compose up --build
```

---

## How it works (30-second version)

1. You enter a **store URL** and **checkout test data** in the dashboard.
2. The **API gateway** validates the request and forwards it to the **orchestrator**.
3. The **orchestrator** creates a `job` row in Postgres and pushes it onto the **Redis queue**.
4. A **worker** picks up the job, launches Playwright, and walks the store:
   product → add to cart → checkout → fill fields → reach final review page.
5. The worker follows the **Find → Verify → Act → Confirm** rule on every interaction.
6. The worker **stops at the final review page**, captures a screenshot + logs, and marks
   the job `awaiting_approval` (or `success` if you only asked it to reach review).
7. You see status, screenshots, and the event timeline live in the dashboard.

The worker **never clicks "Place Order"** unless a human explicitly confirms via the API.

---

## Common commands

```bash
npm run dev              # run web + all services in watch mode
npm run build            # build all workspaces
npm run test             # run all tests
npm run lint             # lint all workspaces
npm run db:migrate       # apply pending DB migrations
npm run db:reset         # drop, recreate, and re-migrate the dev DB
npm run playwright:install
```

Per-workspace, e.g.:

```bash
npm run dev -w services/api-gateway
npm run test -w services/worker-service
```

---

## Project status

This is a **starter skeleton**. It compiles, runs, wires the services together, and
implements the core job lifecycle and the Find → Verify → Act → Confirm automation
primitive. Selectors, payment-iframe handling, and the web UI are intentionally minimal
and marked with `TODO:` comments so you can build on them.

See [`docs/PROGRESS_LOG.md`](docs/PROGRESS_LOG.md) for what's done and what's next.
