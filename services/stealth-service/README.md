# stealth-service (placeholder)

> **Status: stub.** Not implemented in the MVP. This directory marks the
> intended seam in the architecture so it can be added later without reshaping
> the system.

## Intended purpose — the *legitimate* one

In the blueprint this service handles "browser fingerprint / persona testing."
Read that the way the rest of this project is built: as a **QA capability**, not
an evasion capability.

A store owner or QA team legitimately wants to answer questions like:

- Does our checkout render and function correctly across different browser
  personas (viewport sizes, locales, OS, device-pixel-ratios)?
- Does our own bot-detection / anti-fraud configuration behave as intended —
  does it correctly *allow* a known-good test persona and *flag* a known-bad
  one?
- Are there fingerprint-dependent code paths in our storefront that break for
  some legitimate customers?

That is the scope: **testing the store owner's own systems against personas
they define.**

## Explicit non-goals

This service must **not** be built to:

- evade, defeat, or fool third-party anti-bot systems,
- impersonate real users, or rotate identities to bypass rate limits, queues,
  or purchase limits,
- make automation undetectable on stores the operator does not own.

Those are exactly the "risky/weak version" the project brief warns against, and
they are out of scope here. See [`docs/GUARDRAILS.md`](../../docs/GUARDRAILS.md).

## If/when you implement it

A reasonable shape, consistent with the rest of the monorepo:

- Same job model — add the `fingerprint_qa` job type end to end (the type
  already exists in `@checkout-qa/shared`; the worker currently rejects it).
- A `Persona` is a named, version-controlled bundle of Playwright context
  options (viewport, locale, timezone, userAgent, deviceScaleFactor, …).
- The worker loads a persona, visits a fingerprint-reporting test page that the
  operator controls or trusts, and records what that persona looks like.
- Output is a report artifact, stored and surfaced exactly like checkout-QA
  artifacts.

Until then, this file is the placeholder.
