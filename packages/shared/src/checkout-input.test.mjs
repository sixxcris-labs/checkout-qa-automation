import test from 'node:test';
import assert from 'node:assert/strict';

import { createJobRequestSchema, shouldSimulateFullCheckout } from '../dist/index.js';

const contact = {
  email: 'qa-test@example.com',
  firstName: 'Test',
  lastName: 'Buyer',
  address1: '123 QA Lane',
  city: 'Austin',
  region: 'TX',
  postalCode: '78701',
  country: 'US',
};

test('checkout input defaults variant and payment modes for older jobs', () => {
  const result = createJobRequestSchema.safeParse({
    type: 'checkout_qa',
    input: {
      storeUrl: 'https://example-store.myshopify.com',
      keywords: ['classic tee'],
      contact,
    },
  });

  assert.equal(result.success, true);
  assert.equal(result.data.input.variantMode, 'auto_available');
  assert.equal(result.data.input.paymentMode, 'none');
});

test('checkout input accepts override variants and Shopify Bogus Gateway card number', () => {
  const result = createJobRequestSchema.safeParse({
    type: 'checkout_qa',
    input: {
      storeUrl: 'https://example-store.myshopify.com',
      keywords: ['classic tee'],
      variantMode: 'override',
      variantOptions: { Size: 'Large', Color: 'Black' },
      paymentMode: 'test_simulation',
      testPaymentProfile: {
        cardNumber: '1',
        nameOnCard: 'Bogus Gateway',
        expMonth: '12',
        expYear: '30',
        cvv: '111',
        testOnly: true,
      },
      contact,
    },
  });

  assert.equal(result.success, true);
});

test('checkout input defaults test payment profile for test simulation', () => {
  const result = createJobRequestSchema.safeParse({
    type: 'checkout_qa',
    input: {
      storeUrl: 'https://example-store.myshopify.com',
      keywords: ['classic tee'],
      paymentMode: 'test_simulation',
      contact,
    },
  });

  assert.equal(result.success, true);
  assert.equal(result.data.input.testPaymentProfile.cardNumber, '4242424242424242');
  assert.equal(result.data.input.testPaymentProfile.cvv, '111');
});

test('checkout input defaults browser and artifact capture on', () => {
  const result = createJobRequestSchema.safeParse({
    type: 'checkout_qa',
    input: {
      storeUrl: 'https://example-store.myshopify.com',
      keywords: ['classic tee'],
      contact,
    },
  });

  assert.equal(result.success, true);
  // Restored authoritative schema: liveView/visibleBrowser default off;
  // artifact capture defaults on (normalized to true by the preprocess).
  assert.equal(result.data.input.liveView, false);
  assert.equal(result.data.input.captureArtifacts, true);
});

test('shouldSimulateFullCheckout treats test simulation as the compatibility signal', () => {
  assert.equal(
    shouldSimulateFullCheckout({
      paymentMode: 'test_simulation',
      testPaymentProfile: {
        cardNumber: '4242424242424242',
        nameOnCard: 'Bogus Gateway',
        expMonth: '12',
        expYear: '30',
        cvv: '111',
        testOnly: true,
      },
      completeCheckout: false,
    }),
    true,
  );
  assert.equal(
    shouldSimulateFullCheckout({
      paymentMode: 'none',
      testPaymentProfile: undefined,
      completeCheckout: true,
    }),
    true,
  );
});

test('checkout input rejects payment profile when payment simulation is off', () => {
  const result = createJobRequestSchema.safeParse({
    type: 'checkout_qa',
    input: {
      storeUrl: 'https://example-store.myshopify.com',
      paymentMode: 'none',
      testPaymentProfile: {
        cardNumber: '1',
        nameOnCard: 'Bogus Gateway',
        expMonth: '12',
        expYear: '30',
        cvv: '111',
        testOnly: true,
      },
      contact,
    },
  });

  assert.equal(result.success, false);
});
