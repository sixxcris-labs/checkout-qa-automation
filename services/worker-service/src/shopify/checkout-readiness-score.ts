/**
 * checkout-readiness-score.ts — observational QA telemetry scoring.
 *
 * Computes a 0–100 "checkout readiness" score from the job event timeline.
 * The score measures how far the checkout QA run got — it is purely
 * observational and does NOT bypass, evade, or manipulate any third-party
 * queue, throttle, captcha, or risk system.
 *
 * Scoring tiers:
 *   100 = test card filled, final submit button visible, stopped before submission
 *    80 = payment iframe reached, submit button not confirmed
 *    60 = checkout fields filled, payment step not reached
 *    40 = checkout URL reached but did not fully hydrate/complete
 *    20 = product/cart worked but checkout did not open
 *     0 = blocked, challenged, fatal error, or session expired
 */
import type { JobEvent } from '@checkout-qa/shared';

export interface CheckoutReadinessScore {
  /** Numeric score from 0 to 100. */
  score: number;
  /** Human-readable tier label. */
  level: 'complete' | 'good' | 'partial' | 'weak' | 'failed';
  /** One-line explanation of the score. */
  reason: string;
}

/**
 * Calculate the checkout readiness score from a job's event list.
 *
 * Pure function — no side effects, safe to call from the worker or the web UI.
 */
export function calculateCheckoutReadinessScore(
  events: JobEvent[],
): CheckoutReadinessScore {
  const has = (step: string) => events.some((e) => e.step === step);

  // --- Override: perfect run ------------------------------------------------
  if (has('checkout.final_payment_ready')) {
    return {
      score: 100,
      level: 'complete',
      reason:
        'Test payment details filled and final submit button was visible. Stopped before submission.',
    };
  }

  // --- Additive scoring -----------------------------------------------------
  let score = 0;

  if (has('product.nav.ok')) score += 10;
  if (has('variant.select.complete')) score += 10;
  if (has('add_to_cart.click')) score += 15;
  if (has('checkout.entered')) score += 15;
  if (has('checkout.hydration_wait.success')) score += 10;
  if (has('checkout.fields_ready')) score += 15;
  if (has('payment.frame_detected')) score += 10;
  if (has('payment.test_fill.complete')) score += 10;
  if (has('payment.submit_button_visible')) score += 5;

  // --- Deductions -----------------------------------------------------------
  if (has('checkout.loading_shell_detected')) score -= 15;
  if (has('checkout.hydration_wait.timeout')) score -= 20;
  if (has('queue_or_throttle.detected')) score -= 25;
  if (has('checkout.blocked_or_challenged')) score -= 50;
  if (has('checkout.session_expired')) score -= 50;

  score = Math.max(0, Math.min(100, score));

  // --- Tier classification --------------------------------------------------
  if (has('payment.frame_detected')) {
    return {
      score: Math.max(score, 80),
      level: 'good',
      reason:
        'Payment iframe reached, but final payment-ready state was not fully confirmed.',
    };
  }

  if (has('checkout.fields_ready')) {
    return {
      score: Math.max(score, 60),
      level: 'partial',
      reason: 'Checkout fields were filled, but payment step was not reached.',
    };
  }

  if (has('checkout.entered')) {
    return {
      score: Math.max(score, 40),
      level: 'weak',
      reason:
        'Checkout URL was reached, but checkout did not fully complete.',
    };
  }

  if (has('add_to_cart.click')) {
    return {
      score: Math.max(score, 20),
      level: 'weak',
      reason:
        'Product was added to cart, but checkout did not open successfully.',
    };
  }

  return {
    score,
    level: 'failed',
    reason: 'Checkout flow did not reach a reliable checkpoint.',
  };
}
