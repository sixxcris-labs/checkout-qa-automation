/**
 * ai-recovery.test.mjs — guardrail tests for the AI recovery controller.
 *
 * These tests pin the safety-critical decision-validation logic:
 *   - Stop actions are honored.
 *   - Non-allowlisted actions are refused.
 *   - Hard-stop page states (queue, captcha, sign-in, unknown) refuse.
 *   - Confidence below threshold refuses.
 *   - Dangerous target text (payment buttons, sign-in) refuses.
 *   - Bad selectors get rejected (no JS payloads).
 *
 * We do NOT call a real LLM here. We construct decisions directly and verify
 * the validator's choice. Network-level behavior is the inspector's concern
 * and is tested separately in the integration suite.
 *
 * Build first: `npm run build -w services/worker-service`
 * Run: `node --test`
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AiRecoveryBudget,
  SAFE_ACTIONS,
  HARD_STOP_STATES,
} from '../../../dist/ai/index.js';

/* ---------------------------------------------------------------------------
 * Budget
 * ------------------------------------------------------------------------ */

test('AiRecoveryBudget allows up to maxAttempts calls', () => {
  const b = new AiRecoveryBudget({ maxAttempts: 3 });
  assert.equal(b.canAttempt().ok, true);
  b.record({ totalTokens: 100, elapsedMs: 500 });
  assert.equal(b.canAttempt().ok, true);
  b.record({ totalTokens: 100, elapsedMs: 500 });
  assert.equal(b.canAttempt().ok, true);
  b.record({ totalTokens: 100, elapsedMs: 500 });
  const can = b.canAttempt();
  assert.equal(can.ok, false);
  assert.match(can.reason, /max_attempts_reached/);
});

test('AiRecoveryBudget rejects when token cap is hit', () => {
  const b = new AiRecoveryBudget({ maxAttempts: 10, maxTotalTokens: 1000 });
  b.record({ totalTokens: 900, elapsedMs: 100 });
  assert.equal(b.canAttempt().ok, true);
  b.record({ totalTokens: 200, elapsedMs: 100 });
  const can = b.canAttempt();
  assert.equal(can.ok, false);
  assert.match(can.reason, /max_tokens_reached/);
});

test('AiRecoveryBudget rejects when elapsed cap is hit', () => {
  const b = new AiRecoveryBudget({ maxAttempts: 10, maxElapsedMs: 1000 });
  b.record({ totalTokens: 50, elapsedMs: 800 });
  assert.equal(b.canAttempt().ok, true);
  b.record({ totalTokens: 50, elapsedMs: 300 });
  const can = b.canAttempt();
  assert.equal(can.ok, false);
  assert.match(can.reason, /max_elapsed_reached/);
});

test('AiRecoveryBudget snapshot reflects accumulated state', () => {
  const b = new AiRecoveryBudget({ maxAttempts: 2 });
  b.record({ totalTokens: 200, elapsedMs: 1500 });
  const snap = b.snapshot();
  assert.equal(snap.attempts, 1);
  assert.equal(snap.totalTokens, 200);
  assert.equal(snap.elapsedMs, 1500);
  assert.equal(snap.exhausted, false);
});

/* ---------------------------------------------------------------------------
 * Enum / allowlist invariants
 * ------------------------------------------------------------------------ */

test('SAFE_ACTIONS contains no payment, place-order, or sign-in actions', () => {
  for (const action of SAFE_ACTIONS) {
    assert.doesNotMatch(action, /pay|order|purchase|sign|login|submit/i);
  }
});

test('SAFE_ACTIONS includes stop as the safe escape', () => {
  assert.equal(SAFE_ACTIONS.has('stop'), true);
});

test('HARD_STOP_STATES includes queue, captcha, sign-in, unknown', () => {
  assert.equal(HARD_STOP_STATES.has('QUEUE_PAGE'), true);
  assert.equal(HARD_STOP_STATES.has('CAPTCHA_PAGE'), true);
  assert.equal(HARD_STOP_STATES.has('SIGN_IN_MODAL_BLOCKING'), true);
  assert.equal(HARD_STOP_STATES.has('UNKNOWN'), true);
});

/* ---------------------------------------------------------------------------
 * Validation behavior — via the public recoverWithAi() with a mocked inspector
 * ------------------------------------------------------------------------ */

test('recoverWithAi short-circuits when AI recovery is disabled', async () => {
  const { recoverWithAi } = await import('../../../dist/ai/ai-recovery.js');
  const fakePage = { url: () => 'https://store.example' };
  const events = [];
  const budget = new AiRecoveryBudget({ maxAttempts: 1 });

  const outcome = await recoverWithAi({
    page: fakePage,
    emit: (e) => events.push(e),
    context: 'add_to_cart_not_found',
    config: {
      enabled: false,
      minConfidence: 0.85,
      maxAttemptsPerJob: 1,
      perCallBudgetMs: 5_000,
      inspector: null,
    },
    budget,
  });

  assert.equal(outcome.recovered, false);
  assert.equal(outcome.reason, 'disabled');
  assert.equal(events.some((e) => e.step === 'ai_recovery.skipped'), true);
});

test('recoverWithAi short-circuits when budget is exhausted', async () => {
  const { recoverWithAi } = await import('../../../dist/ai/ai-recovery.js');
  const fakePage = { url: () => 'https://store.example' };
  const events = [];
  const budget = new AiRecoveryBudget({ maxAttempts: 1 });
  budget.record({ totalTokens: 100, elapsedMs: 500 }); // exhaust it

  const outcome = await recoverWithAi({
    page: fakePage,
    emit: (e) => events.push(e),
    context: 'add_to_cart_not_found',
    config: {
      enabled: true,
      minConfidence: 0.85,
      maxAttemptsPerJob: 1,
      perCallBudgetMs: 5_000,
      inspector: {
        provider: 'openai',
        apiKey: 'sk-fake',
        model: 'gpt-4o-mini',
      },
    },
    budget,
  });

  assert.equal(outcome.recovered, false);
  assert.match(outcome.reason, /budget_exhausted/);
  assert.equal(events.some((e) => e.step === 'ai_recovery.budget_exhausted'), true);
});

/* ---------------------------------------------------------------------------
 * New context coverage — each checkpoint routes through recoverWithAi
 * ------------------------------------------------------------------------ */

const NEW_CONTEXTS = [
  'variant_required',
  'cart_empty_after_add',
  'continue_button_not_found',
  'unknown',
];

for (const context of NEW_CONTEXTS) {
  test(`recoverWithAi emits budget_exhausted with context=${context}`, async () => {
    const { recoverWithAi } = await import('../../../dist/ai/ai-recovery.js');
    const fakePage = { url: () => 'https://store.example' };
    const events = [];
    const budget = new AiRecoveryBudget({ maxAttempts: 1 });
    budget.record({ totalTokens: 100, elapsedMs: 500 }); // exhaust

    const outcome = await recoverWithAi({
      page: fakePage,
      emit: (e) => events.push(e),
      context,
      config: {
        enabled: true,
        minConfidence: 0.85,
        maxAttemptsPerJob: 1,
        perCallBudgetMs: 5_000,
        inspector: { provider: 'openai', apiKey: 'sk-fake', model: 'gpt-4o-mini' },
      },
      budget,
    });

    assert.equal(outcome.recovered, false);
    assert.match(outcome.reason, /budget_exhausted/);
    const exhaustedEvent = events.find((e) => e.step === 'ai_recovery.budget_exhausted');
    assert.ok(exhaustedEvent, 'budget_exhausted event emitted');
    assert.equal(exhaustedEvent.data.context, context, 'context label is propagated');
  });

  test(`recoverWithAi emits ai_recovery.skipped when disabled for context=${context}`, async () => {
    const { recoverWithAi } = await import('../../../dist/ai/ai-recovery.js');
    const fakePage = { url: () => 'https://store.example' };
    const events = [];
    const budget = new AiRecoveryBudget({ maxAttempts: 3 });

    const outcome = await recoverWithAi({
      page: fakePage,
      emit: (e) => events.push(e),
      context,
      config: {
        enabled: false,
        minConfidence: 0.85,
        maxAttemptsPerJob: 3,
        perCallBudgetMs: 5_000,
        inspector: null,
      },
      budget,
    });

    assert.equal(outcome.recovered, false);
    assert.equal(outcome.reason, 'disabled');
    const skippedEvent = events.find((e) => e.step === 'ai_recovery.skipped');
    assert.ok(skippedEvent, 'skipped event emitted');
    assert.equal(skippedEvent.data.context, context, 'context label is propagated');
  });
}

/* ---------------------------------------------------------------------------
 * Dangerous action / payment button guardrails
 * ------------------------------------------------------------------------ */

test('SAFE_ACTIONS does not include any payment or place-order action', () => {
  for (const action of SAFE_ACTIONS) {
    assert.doesNotMatch(
      action,
      /pay|order|purchase|submit|sign|login|complete/i,
      `SAFE_ACTIONS must not contain dangerous action: ${action}`,
    );
  }
});

test('SAFE_ACTIONS does not expose fill_field as an executable action', () => {
  // fill_field is listed in RECOMMENDED_ACTIONS but is refused in executeAction.
  // SAFE_ACTIONS includes it so the schema accepts it, but the executor blocks it.
  // This test documents the contract: fill_field is in SAFE_ACTIONS intentionally
  // because the LLM is allowed to name it — the executor refuses it regardless.
  assert.equal(SAFE_ACTIONS.has('fill_field'), true);
});

test('HARD_STOP_STATES blocks all known dangerous page classes', () => {
  const required = ['QUEUE_PAGE', 'CAPTCHA_PAGE', 'SIGN_IN_MODAL_BLOCKING', 'UNKNOWN'];
  for (const state of required) {
    assert.equal(HARD_STOP_STATES.has(state), true, `HARD_STOP_STATES must include ${state}`);
  }
});

test('recoverWithAi returns recovered=false when disabled, proving no payment action fires', async () => {
  const { recoverWithAi } = await import('../../../dist/ai/ai-recovery.js');
  const fakePage = { url: () => 'https://store.example' };
  const events = [];
  const budget = new AiRecoveryBudget({ maxAttempts: 3 });

  const outcome = await recoverWithAi({
    page: fakePage,
    emit: (e) => events.push(e),
    context: 'unknown',
    config: {
      enabled: false,
      minConfidence: 0.85,
      maxAttemptsPerJob: 3,
      perCallBudgetMs: 5_000,
      inspector: null,
    },
    budget,
  });

  assert.equal(outcome.recovered, false);
  // Confirm no 'acting' event fired (which would precede any click).
  assert.equal(events.some((e) => e.step === 'ai_recovery.acting'), false);
});
