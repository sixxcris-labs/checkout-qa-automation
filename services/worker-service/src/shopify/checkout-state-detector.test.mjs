import test from 'node:test';
import assert from 'node:assert/strict';

import { classifyCheckoutState } from '../../dist/shopify/checkout-state-detector.js';

const baseSnapshot = {
  url: 'https://store.example/products/shirt',
  isCheckoutUrl: false,
  isCartUrl: false,
  hasBlockingOverlay: false,
  hasQueueOrThrottle: false,
  hasReviewMarker: false,
  hasPaymentFrame: false,
  hasPaymentMarkers: false,
  hasShippingMarkers: false,
  hasContactMarkers: false,
  hasDeliveryMarkers: false,
  hasOrderSummaryMarkers: false,
  hasCheckoutLoadingIndicators: false,
  visibleFieldCount: 0,
  visibleButtonLabels: [],
  hasCartDrawerMarkers: false,
  hasOutOfStockMarkers: false,
  hasVariantInvalid: false,
  hasProductPageMarkers: false,
};

const snap = (overrides) => ({ ...baseSnapshot, ...overrides });

test('blocking overlay outranks every other signal', () => {
  assert.equal(
    classifyCheckoutState(
      snap({ hasBlockingOverlay: true, hasReviewMarker: true, isCheckoutUrl: true }),
    ),
    'blocked_by_overlay',
  );
});

test('queue/throttle outranks normal flow signals', () => {
  assert.equal(
    classifyCheckoutState(
      snap({ hasQueueOrThrottle: true, isCheckoutUrl: true, hasContactMarkers: true }),
    ),
    'queue_or_throttle',
  );
});

test('review marker beats payment-frame signal', () => {
  assert.equal(
    classifyCheckoutState(snap({ hasReviewMarker: true, hasPaymentFrame: true })),
    'review_ready',
  );
});

test('payment iframe alone classifies as checkout_payment', () => {
  assert.equal(
    classifyCheckoutState(snap({ hasPaymentFrame: true })),
    'checkout_payment',
  );
});

test('checkout URL + shipping markers => checkout_shipping (not contact)', () => {
  assert.equal(
    classifyCheckoutState(
      snap({ isCheckoutUrl: true, hasShippingMarkers: true, hasContactMarkers: true }),
    ),
    'checkout_shipping',
  );
});

test('checkout URL + contact markers only => checkout_contact', () => {
  assert.equal(
    classifyCheckoutState(snap({ isCheckoutUrl: true, hasContactMarkers: true })),
    'checkout_contact',
  );
});

test('cart URL classifies as cart_page even if drawer markers also present', () => {
  assert.equal(
    classifyCheckoutState(snap({ isCartUrl: true, hasCartDrawerMarkers: true })),
    'cart_page',
  );
});

test('drawer markers alone classify as cart_drawer', () => {
  assert.equal(
    classifyCheckoutState(snap({ hasCartDrawerMarkers: true })),
    'cart_drawer',
  );
});

test('out of stock markers classify as out_of_stock', () => {
  assert.equal(
    classifyCheckoutState(snap({ hasOutOfStockMarkers: true, hasProductPageMarkers: true })),
    'out_of_stock',
  );
});

test('variant invalid markers classify as variant_required', () => {
  assert.equal(
    classifyCheckoutState(snap({ hasVariantInvalid: true, hasProductPageMarkers: true })),
    'variant_required',
  );
});

test('plain product page markers classify as product_page', () => {
  assert.equal(
    classifyCheckoutState(snap({ hasProductPageMarkers: true })),
    'product_page',
  );
});

test('no signals at all => unknown', () => {
  assert.equal(classifyCheckoutState(snap({})), 'unknown');
});

test('checkout URL + delivery markers => checkout_delivery', () => {
  assert.equal(
    classifyCheckoutState(snap({ isCheckoutUrl: true, hasDeliveryMarkers: true })),
    'checkout_delivery',
  );
});

test('checkout URL + order summary + visible fields => checkout_review_or_payment_ready', () => {
  assert.equal(
    classifyCheckoutState(
      snap({ isCheckoutUrl: true, hasOrderSummaryMarkers: true, visibleFieldCount: 6 }),
    ),
    'checkout_review_or_payment_ready',
  );
});

test('Nike-style fallback: /checkout URL + fields visible but no specific markers => checkout_loading (NOT unknown)', () => {
  // This is the exact bug from the Nike run that produced lastDetectedState=unknown
  // while checkoutFieldsReady=true.
  assert.equal(
    classifyCheckoutState(snap({ isCheckoutUrl: true, visibleFieldCount: 4 })),
    'checkout_loading',
  );
});

test('checkout URL + loading indicators (skeleton/spinner) => checkout_loading', () => {
  assert.equal(
    classifyCheckoutState(
      snap({ isCheckoutUrl: true, hasCheckoutLoadingIndicators: true, visibleFieldCount: 0 }),
    ),
    'checkout_loading',
  );
});

test('checkout_delivery beats checkout_shipping when both apply', () => {
  assert.equal(
    classifyCheckoutState(
      snap({ isCheckoutUrl: true, hasDeliveryMarkers: true, hasShippingMarkers: true }),
    ),
    'checkout_delivery',
  );
});
