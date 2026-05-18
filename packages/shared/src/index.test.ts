/**
 * Smoke tests for shared schemas. Run with `npm test` (node:test).
 * Build the package first (`npm run build`) so the .js imports resolve.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createJobRequestSchema, isTerminal } from '../dist/index.js';

test('valid checkout job request passes validation', () => {
  const result = createJobRequestSchema.safeParse({
    type: 'checkout_qa',
    input: {
      storeUrl: 'https://example-store.myshopify.com',
      keywords: ['classic tee'],
      quantity: 1,
      target: 'reach_review',
      contact: {
        email: 'qa-test@example.com',
        firstName: 'Test',
        lastName: 'Buyer',
        address1: '123 QA Lane',
        city: 'Austin',
        region: 'TX',
        postalCode: '78701',
        country: 'us',
      },
    },
  });
  assert.equal(result.success, true);
  // country should be upper-cased by the transform.
  if (result.success && result.data.type === 'checkout_qa') {
    assert.equal(result.data.input.contact.country, 'US');
  }
});

test('checkout job request with bad email fails validation', () => {
  const result = createJobRequestSchema.safeParse({
    type: 'checkout_qa',
    input: {
      storeUrl: 'https://example-store.myshopify.com',
      keywords: ['classic tee'],
      quantity: 1,
      contact: {
        email: 'not-an-email',
        firstName: 'Test',
        lastName: 'Buyer',
        address1: '123 QA Lane',
        city: 'Austin',
        region: 'TX',
        postalCode: '78701',
        country: 'US',
      },
    },
  });
  assert.equal(result.success, false);
});

test('isTerminal correctly identifies terminal statuses', () => {
  assert.equal(isTerminal('success'), true);
  assert.equal(isTerminal('failed'), true);
  assert.equal(isTerminal('cancelled'), true);
  assert.equal(isTerminal('running'), false);
  assert.equal(isTerminal('awaiting_approval'), false);
});
