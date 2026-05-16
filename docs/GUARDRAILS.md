# Guardrails

This document is part of the architecture, not a footnote. The difference
between the legitimate version of this project and the version that "gets into
legal, platform, payment, and anti-bot trouble fast" is enforced here.

---

## What this tool is for

A **checkout QA / RPA tool**: it verifies that an e-commerce store's checkout
flow works, by driving a real browser through product → cart → checkout → the
final review page, capturing screenshots, a full event log, and any errors.

Legitimate uses:

- A Shopify store owner regression-testing checkout after a theme or app change.
- A QA team running checkout smoke tests on a schedule.
- An agency verifying a client store before launch.
- A CRO consultant simulating abandoned-checkout scenarios on a store they're
  engaged to optimize.

The common thread: **testing a store's own checkout, with test data or data the
operator is authorized to use.**

---

## What this tool is not for

It is explicitly **not** an "auto-checkout bot for buying limited products
faster than humans." It must not be built or used to:

- bypass or defeat queues, captchas, anti-bot systems, or rate limits;
- beat other customers to limited drops or limited inventory;
- place real orders automatically;
- impersonate real users or rotate identities to evade retailer protections;
- operate against stores the user does not own or is not authorized to test.

Those uses are where the legal, payment-network, platform-ToS, and anti-fraud
problems live. They are out of scope by design.

---

## The hard rules (enforced in code)

These are not aspirational. Each maps to a specific place in the codebase.

### 1. The worker never places an order on its own

There is **no code path** in which the worker clicks "Place Order" autonomously.

- The Shopify flow (`worker-service/src/shopify/checkout-flow.ts`) *locates* the
  place-order button only to confirm the review page rendered — it never clicks
  it.
- The job status machine (`orchestrator-service/src/lib/job-service.ts`,
  `ALLOWED_TRANSITIONS`) has no transition that places an order without passing
  through the explicit approval path.

### 2. Jobs stop at the final review page

The two job targets are `reach_review` and `await_approval`. There is
intentionally **no `place_order` target**.

- `reach_review` — the flow stops at the review page; the job ends `success`.
- `await_approval` — the flow stops at the review page; the job parks in
  `awaiting_approval` and waits for a human.

### 3. Approval is explicit, deliberate, and audited

To move a job out of `awaiting_approval` toward placement, a human must call
`POST /v1/jobs/:id/approve` with a body that:

- contains `confirmPlaceOrder: true` — a literal `true`, validated by Zod
  (`approveJobRequestSchema`), so it cannot be defaulted or coerced; and
- contains `approvedBy` — a name, recorded in the job's append-only event log.

The dashboard surfaces this as a separate control that requires typing an
approver name. There is no "approve all", no auto-approve timer, no implicit
consent.

> Note: in this skeleton, actually performing a placement *after* approval is
> intentionally left unimplemented. The MVP is a QA tool — it records that a job
> reached review and a human consented. If you ever extend this to perform a
> real placement, that work must stay behind this approval gate, must be limited
> to stores the operator owns, and should default to PSP sandbox / test mode.

### 4. No real payment data

- The MVP flow stops **before** payment is required and never enters card data.
- `worker-service/src/shopify/payment-iframe.ts` can *detect* a payment iframe
  (as a checkout-step checkpoint) but its field-filling helper is guarded by
  `assertSandboxTestCard()`, which refuses unless the caller explicitly confirms
  sandbox/test mode **and** passes a recognised PSP test card number.
- Real payment cards are never accepted. The checkout contact schema collects
  shipping/contact info only — no card fields exist in it.

### 5. The worker identifies as automation

`worker-service/src/automation/browser.ts` sets a user-agent that openly
identifies the client as a QA automation agent. The tool does **not** ship
fingerprint spoofing, stealth plugins, or evasion techniques. If a store's
anti-bot system blocks it, that is the system working correctly — the tool does
not work around it.

### 6. Respect captchas and rate limits

If the flow encounters a captcha or a rate-limit response, the correct behaviour
is to stop and report it as a job event — not to solve, bypass, or retry around
it. (The skeleton's flow stops when it can't verify the next element; captcha
walls naturally fail the verification gates. Make this explicit as you extend
the flow.)

### 7. Act only within the visible UI

The automation interacts with the rendered page the way a user would —
verifying elements are visible and clickable before acting. It does not call
private store APIs, manipulate hidden form state, or script around the UI.

### 8. Don't guess sensitive info

The worker fills only the data explicitly provided in the job's `input.contact`.
It never invents, guesses, or auto-fills personal, payment, or account data.

---

## Operational guidance

- **Only test stores you own or are authorized to test.** This is a contractual
  and legal line, not a technical one — the tool can't enforce it for you. Make
  authorization an onboarding requirement.
- **Prefer development / sandbox stores.** Shopify development stores and PSP
  test mode exist for exactly this.
- **Keep the audit trail.** The `events[]` timeline and `approvedBy` records are
  there so every automation run is accountable. Don't strip them.

---

## If you're tempted to remove a guardrail

Removing one of these doesn't make the tool "more capable" — it converts a
sellable, legitimate QA product into something with platform-ban, chargeback,
and legal exposure. The blueprint's own blunt assessment said as much. Keep the
guardrails; they're the product's license to exist.
