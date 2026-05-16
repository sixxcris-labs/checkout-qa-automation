# ADR-0001: Monorepo with a three-service split

- **Status:** Accepted
- **Date:** 2026-05-14
- **Context:** Initial architecture for the Checkout QA Automation MVP.

## Context

The blueprint describes an api-gateway, an orchestrator, workers, and a
stealth-service, backed by Postgres and a queue. We need to decide (a) how the
code is organised across repositories, and (b) where the service boundaries sit
and why.

Forces at play:

- A small team needs to move fast — a change often touches a shared type *and*
  more than one service in the same logical unit of work.
- The job status machine must have exactly one writer, or concurrent updates
  race.
- The browser-automation tier (Chromium) is the expensive, failure-prone part
  and must scale independently of everything else.
- Front end and back end must not drift apart on request/response shapes
  (blueprint Rule 14: a single shared type definition).

## Decision

**Monorepo, npm workspaces.** One repository containing `web`, the three
`services/*`, `packages/shared`, `db`, `scripts`, and `docs`.

**Three runtime services, split by state ownership and scaling profile:**

| Service | State | Scaling profile | Why it's its own service |
|---|---|---|---|
| `api-gateway` | none | scales with API traffic | The public edge. Auth, validation, CORS, routing. Hardened and exposed independently of internal services. |
| `orchestrator-service` | owns Postgres + Redis | scales modestly | The **only** writer of the job status machine. Centralising it removes transition races by construction. |
| `worker-service` | none (browser is ephemeral) | scales with job volume (1→100) | Chromium is heavy and crash-prone. Stateless workers are disposable and horizontally scalable. |

`stealth-service` is scaffolded as a documented placeholder so the seam exists,
but is not built in the MVP.

## Consequences

**Positive**

- One PR can change a shared type and every consumer atomically; no cross-repo
  version dance.
- `packages/shared` is the single source of truth for job types, the status
  machine, Zod schemas, and API contract types — front and back physically
  cannot drift.
- Each service has one clear reason to exist and one scaling story.
- The status machine has a single writer, so transitions can't race.

**Negative / trade-offs**

- A monorepo needs workspace-aware tooling and discipline so service boundaries
  don't erode into a tangle of cross-imports. Mitigation: services depend on
  `@checkout-qa/shared` and on each other only over HTTP, never by importing
  each other's `src`.
- All services share one CI pipeline; a slow test in one slows the whole build.
  Acceptable at this size; revisit with per-workspace pipelines if it bites.
- The orchestrator is a coordination point. It is not a single point of failure
  for *running* jobs (workers continue), but job creation and state updates
  depend on it. Acceptable for the MVP; it's stateless apart from its stores and
  can run multiple replicas behind the gateway later.

## Alternatives considered

- **Polyrepo (one repo per service).** Rejected for the MVP: the overhead of
  versioning and releasing `shared` across repos outweighs the isolation
  benefit for a small team.
- **Single monolith.** Rejected: the worker's scaling and failure profile is
  so different from the gateway's that coupling them wastes resources and
  couples blast radius.
- **Each service writes job state directly.** Rejected: multiple writers to the
  status machine reintroduces exactly the race conditions the orchestrator
  exists to prevent.
