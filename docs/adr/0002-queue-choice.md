# ADR-0002: Redis-list reliable-queue for the MVP

- **Status:** Accepted
- **Date:** 2026-05-14
- **Context:** Choosing the job queue between the orchestrator and the workers.

## Context

The orchestrator produces job messages; workers consume them and run browser
automation. We need a queue. Requirements for the MVP:

- A job must not be lost if a worker crashes mid-run.
- Multiple workers consume in parallel without double-processing a job.
- Minimal new infrastructure — Redis is already in the stack for coordination.
- The eventual need for retries-with-backoff, delayed jobs, priorities, and a
  queue UI is real, but **not** an MVP requirement.

## Decision

Use a **Redis list with the reliable-queue pattern** for the MVP.

- Producer: `LPUSH` onto the main queue list (`checkout-qa:jobs`).
- Consumer: `BRPOPLPUSH` atomically moves a job from the main list onto a
  **per-worker processing list** (`checkout-qa:jobs:processing:<workerId>`). The
  job is therefore never "in flight nowhere".
- On clean completion the worker `LREM`s the entry from its processing list.
- On worker start, anything left in that worker's processing list from a
  previous crashed run is pushed back onto the main queue (`recoverOrphans`).

Crucially, the **message contract** (`QueuedJobMessage` in
`packages/shared/src/job.ts`) and the queue name constant are defined once in
`shared`. Producer and consumer both depend on that contract, not on each
other.

## Consequences

**Positive**

- Zero new infrastructure — reuses the Redis instance already present.
- Crash-safe: a job is always either on the main queue or on exactly one
  worker's processing list.
- Parallel consumption is correct: `BRPOPLPUSH` is atomic, so two workers can't
  claim the same job.
- The upgrade path is *localized*. Because `QueuedJobMessage` is the stable
  contract, swapping the implementation touches only two files —
  `orchestrator-service/src/queue/job-queue.ts` (producer) and
  `worker-service/src/queue-consumer.ts` (consumer). No service contract, no
  database, and no shared type changes.

**Negative / trade-offs**

- No built-in retries, backoff, delayed jobs, priorities, or dead-letter queue —
  these would have to be hand-rolled, which is exactly when we should stop
  hand-rolling.
- Orphan recovery currently runs only when *that same worker* restarts. A truly
  dead worker's processing list needs a separate reaper process to re-queue its
  jobs. Tracked as an open item in `PROGRESS_LOG.md`.
- No queue observability UI.

These are acceptable for an MVP whose goal is to prove the end-to-end flow, and
each is a known, bounded gap rather than a hidden one.

## Upgrade trigger

Move to **BullMQ** (still Redis-backed, so no infra change) when any of the
following becomes a real requirement: retry-with-backoff, delayed/scheduled
jobs, job priorities, a dead-letter queue, or a queue dashboard. RabbitMQ or a
managed queue (SQS) would only be warranted if we outgrow Redis itself, which is
not foreseeable at the blueprint's 20–100-worker target.

## Alternatives considered

- **BullMQ now.** Rejected for the MVP only on "minimal moving parts" grounds —
  it's the explicitly planned next step, not a rejected option.
- **RabbitMQ.** Rejected: a whole new piece of infrastructure for capabilities
  the MVP doesn't need yet.
- **Plain `LPUSH`/`BRPOP` without a processing list.** Rejected: a worker
  crashing between `BRPOP` and finishing the job loses that job silently.
- **Postgres-as-a-queue (`SELECT … FOR UPDATE SKIP LOCKED`).** Reasonable, and
  keeps everything in one store — but Redis is already present for coordination,
  and a blocking pop is a more natural fit than polling the DB.
