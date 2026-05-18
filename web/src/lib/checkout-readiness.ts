/**
 * checkout-readiness.ts — browser-side checkout readiness score calculator.
 *
 * Identical algorithm to the worker-side module at
 * services/worker-service/src/shopify/checkout-readiness-score.ts.
 *
 * Duplicated here because the worker module runs in Node and cannot be
 * imported directly into the Vite/browser bundle. The function is small
 * and pure, so duplication is acceptable.
 *
 * This is purely observational QA telemetry. It does NOT bypass, evade,
 * or manipulate any third-party queue, throttle, captcha, or risk system.
 */

export interface CheckoutReadinessScore {
  score: number;
  level: 'complete' | 'good' | 'partial' | 'weak' | 'failed';
  reason: string;
}

interface MinimalEvent {
  step: string;
}

export function calculateCheckoutReadinessScore(
  events: MinimalEvent[],
): CheckoutReadinessScore {
  const has = (step: string) => events.some((e) => e.step === step);

  // Override: perfect run
  if (has('checkout.final_payment_ready')) {
    return {
      score: 100,
      level: 'complete',
      reason:
        'Test payment details filled and final submit button was visible. Stopped before submission.',
    };
  }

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

  if (has('checkout.loading_shell_detected')) score -= 15;
  if (has('checkout.hydration_wait.timeout')) score -= 20;
  if (has('queue_or_throttle.detected')) score -= 25;
  if (has('checkout.blocked_or_challenged')) score -= 50;
  if (has('checkout.session_expired')) score -= 50;

  score = Math.max(0, Math.min(100, score));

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
