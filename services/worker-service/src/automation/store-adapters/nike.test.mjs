import test from 'node:test';
import assert from 'node:assert/strict';

import {
  nikeAdapter,
  isNikeStore,
  nikeReadCartCount,
  NIKE_DRAWER_CONTENT,
} from '../../../dist/automation/store-adapters/nike.js';

/**
 * Mirrors the FakePage/FakeLocator/collectEvents style of
 * automation/resilient-fill.test.mjs (the spec referenced
 * shopify/adaptive-checkout.test.mjs, which does not exist in this repo).
 *
 * Visibility is keyed by the EXACT selector string nike.ts uses, since the
 * mock does not implement CSS semantics. A click can mutate visibility/url
 * via a registered effect, modelling Nike opening the bag.
 */
class FakeLocator {
  constructor(page, selector, opts = {}) {
    this.page = page;
    this.selector = selector;
    this._filter = opts.filter ?? null; // RegExp when created via .filter()
    this._modalPart = opts.modalPart ?? null;
  }

  first() {
    return this;
  }

  filter({ hasText }) {
    return new FakeLocator(this.page, this.selector, { filter: hasText });
  }

  locator(sub) {
    // Child of the matched error-modal locator → resolve modal sub-parts.
    if (this._filter && this.page.modal && this._filter.test(this.page.modal.text)) {
      return new FakeLocator(this.page, sub, { modalPart: sub });
    }
    return new FakeLocator(this.page, sub);
  }

  async isVisible() {
    if (this._filter) {
      return Boolean(this.page.modal && this._filter.test(this.page.modal.text));
    }
    return this.page.visible.has(this.selector);
  }

  async textContent() {
    if (this._modalPart) {
      if (/h1|h2|h3|header|title/i.test(this._modalPart)) {
        return this.page.modal?.title ?? 'Error';
      }
      return this.page.modal?.text ?? null;
    }
    if (this._filter) {
      if (this.page.modal && this._filter.test(this.page.modal.text)) {
        return this.page.modal.text;
      }
      throw new Error('filtered element not found');
    }
    return this.page.text.get(this.selector) ?? null;
  }

  async allTextContents() {
    if (this._modalPart === 'button') return this.page.modal?.buttons ?? [];
    return [];
  }

  async getAttribute(name) {
    return this.page.attrs.get(`${this.selector}@@${name}`) ?? null;
  }

  async waitFor() {
    if (!this.page.visible.has(this.selector)) {
      throw new Error(`not attached: ${this.selector}`);
    }
  }

  async scrollIntoViewIfNeeded() {}

  async click() {
    const effect = this.page.clickEffects.get(this.selector);
    if (effect) effect(this.page);
  }
}

class FakePage {
  constructor(url) {
    this.currentUrl = url;
    this.visible = new Set();
    this.text = new Map();
    this.attrs = new Map();
    this.clickEffects = new Map();
    this.modal = null; // { text, title, buttons }
  }

  url() {
    return this.currentUrl;
  }

  locator(selector) {
    return new FakeLocator(this, selector);
  }

  async goto(url) {
    this.currentUrl = url;
  }

  // --- test helpers ---
  setSelectorVisible(selector, visible, text) {
    if (visible) {
      this.visible.add(selector);
      if (text !== undefined) this.text.set(selector, text);
    } else {
      this.visible.delete(selector);
    }
  }

  onClick(selector, effect) {
    this.clickEffects.set(selector, effect);
  }
}

function collectEvents() {
  const events = [];
  return { events, emit: (event) => events.push(event) };
}

const PRODUCT_URL = 'https://www.nike.com/t/air-zoom-pegasus/ABC123-001';

// Exact selector strings copied from nike.ts (not exported there).
const SEL = {
  checkoutText: 'text=/Checkout/i',
  bagLink: 'a[href$="/cart"]',
  // Nike stores the bag count in aria-label="Bag Items: N" on a[href$="/cart"].
  bagCount: 'a[href$="/cart"]',
  cartLineItem: '[data-testid*="cart-item" i]',
  cartEmpty: 'text=/There are no items in your bag/i',
  subtotalDash: 'text=/Subtotal\\s*[—–]\\s*$/i',
};

test('isNikeStore matches nike.com hosts', () => {
  assert.equal(isNikeStore('https://www.nike.com/'), true);
  assert.equal(isNikeStore('https://nike.com/t/foo'), true);
  assert.equal(isNikeStore('https://store.nike.com/'), true);
  assert.equal(isNikeStore('https://example.com'), false);
});

test('nikeAdapter.confirmAddToCart returns success on bag count delta', async () => {
  const page = new FakePage(PRODUCT_URL);
  // Nike stores count in aria-label="Bag Items: N" on a[href$="/cart"].
  page.setSelectorVisible(SEL.bagCount, true);
  page.attrs.set(`${SEL.bagCount}@@aria-label`, 'Bag Items: 1');
  const { events, emit } = collectEvents();

  const result = await nikeAdapter.confirmAddToCart(page, emit, 0);

  assert.equal(result.success, true);
  assert.ok(result.signals.includes('cart_count_changed'));
  assert.ok(events.some((e) => e.step === 'nike.cart.confirm.bag_count'));
});

test('nikeAdapter.confirmAddToCart rejects bare "Checkout" header text and then probes', async () => {
  const page = new FakePage(PRODUCT_URL);
  page.setSelectorVisible(SEL.checkoutText, true);
  page.setSelectorVisible(SEL.bagLink, true);
  page.onClick(SEL.bagLink, (p) => p.setSelectorVisible(SEL.cartLineItem, true));
  const { events, emit } = collectEvents();

  const result = await nikeAdapter.confirmAddToCart(page, emit, null);

  assert.equal(result.success, true);
  assert.ok(result.signals.includes('nike_probed_cart_line'));
  const startIdx = events.findIndex((e) => e.step === 'nike.cart.probe.start');
  const lineIdx = events.findIndex((e) => e.step === 'nike.cart.probe.line_item_found');
  assert.ok(startIdx !== -1 && lineIdx !== -1 && startIdx < lineIdx);
});

test('nikeAdapter.confirmAddToCart returns nike_add_to_bag_empty_after_probe when probe reveals empty bag', async () => {
  const page = new FakePage(PRODUCT_URL);
  page.setSelectorVisible(SEL.checkoutText, true);
  page.setSelectorVisible(SEL.bagLink, true);
  page.onClick(SEL.bagLink, (p) => p.setSelectorVisible(SEL.cartEmpty, true));
  const { events, emit } = collectEvents();

  const result = await nikeAdapter.confirmAddToCart(page, emit, null);

  assert.equal(result.success, false);
  assert.ok(result.signals.includes('nike_add_to_bag_empty_after_probe'));
  assert.ok(events.some((e) => e.step === 'nike.cart.probe.empty'));
});

test('nikeAdapter.confirmAddToCart returns nike_add_to_bag_unconfirmed when probe finds nothing', async () => {
  const page = new FakePage(PRODUCT_URL);
  page.setSelectorVisible(SEL.checkoutText, true);
  page.setSelectorVisible(SEL.bagLink, true);
  // No click effect — probing the bag reveals nothing new.
  const { events, emit } = collectEvents();

  const result = await nikeAdapter.confirmAddToCart(page, emit, null);

  assert.equal(result.success, false);
  assert.ok(result.signals.includes('nike_add_to_bag_unconfirmed'));
  assert.ok(result.signals.includes('checkout_text_only'));
  assert.ok(events.some((e) => e.step === 'nike.cart.confirm.unconfirmed'));
});

test('nikeAdapter.confirmAddToCart still returns nike_add_to_bag_error_modal when modal appears', async () => {
  const page = new FakePage(PRODUCT_URL);
  // Even with a bag drawer "open", the error modal must short-circuit.
  page.setSelectorVisible('[role="dialog"]:has-text("Bag")', true);
  page.modal = {
    text: 'Sorry, we were unable to add this item to your bag.',
    title: 'Unable to add',
    buttons: ['OK'],
  };
  const { events, emit } = collectEvents();

  const result = await nikeAdapter.confirmAddToCart(page, emit, null);

  assert.equal(result.success, false);
  assert.ok(result.signals.includes('nike_add_to_bag_error_modal'));
  assert.ok(events.some((e) => e.step === 'nike.cart.confirm.error_modal'));
  // Probe must NOT have run — the modal path returns first.
  assert.ok(!events.some((e) => e.step === 'nike.cart.probe.start'));
});

test('nikeAdapter.confirmAddToCart detects empty bag via Subtotal em-dash', async () => {
  const page = new FakePage(PRODUCT_URL);
  page.setSelectorVisible(SEL.checkoutText, true);
  page.setSelectorVisible(SEL.bagLink, true);
  // Probing the bag reveals a Subtotal row with an em-dash instead of a price.
  page.onClick(SEL.bagLink, (p) => p.setSelectorVisible(SEL.subtotalDash, true));
  const { events, emit } = collectEvents();

  const result = await nikeAdapter.confirmAddToCart(page, emit, null);

  assert.equal(result.success, false);
  assert.ok(result.signals.includes('nike_add_to_bag_empty_after_probe'));
  assert.ok(!result.signals.includes('nike_add_to_bag_unconfirmed'));
  assert.ok(events.some((e) => e.step === 'nike.cart.probe.empty'));
});

test('nikeAdapter.confirmAddToCart restores the product URL after a probe that navigated', async () => {
  const page = new FakePage(PRODUCT_URL);
  page.setSelectorVisible(SEL.checkoutText, true);
  page.setSelectorVisible(SEL.bagLink, true);
  // Probe click navigates to /cart, but the bag has no line items.
  page.onClick(SEL.bagLink, (p) => {
    p.currentUrl = 'https://www.nike.com/cart';
  });
  const { events, emit } = collectEvents();

  const result = await nikeAdapter.confirmAddToCart(page, emit, null);

  assert.equal(result.success, false);
  assert.ok(result.signals.includes('nike_add_to_bag_empty_after_probe'));
  // Non-destructive: page returned to the product URL for adaptive retry.
  assert.ok(events.some((e) => e.step === 'nike.cart.probe.restore_url'));
  assert.equal(page.url(), PRODUCT_URL);
});

// ─── nikeReadCartCount ─────────────────────────────────────────────────────

test('nikeReadCartCount returns count from aria-label "Bag Items: 3"', async () => {
  const page = new FakePage(PRODUCT_URL);
  page.setSelectorVisible('a[href$="/cart"]', true);
  page.attrs.set('a[href$="/cart"]@@aria-label', 'Bag Items: 3');

  const count = await nikeReadCartCount(page);

  assert.equal(count, 3);
});

test('nikeReadCartCount returns 0 for aria-label "Bag Items: 0" (not null)', async () => {
  const page = new FakePage(PRODUCT_URL);
  page.setSelectorVisible('a[href$="/cart"]', true);
  page.attrs.set('a[href$="/cart"]@@aria-label', 'Bag Items: 0');

  const count = await nikeReadCartCount(page);

  // 0 is a valid read — the bag was seen and is empty. Must not return null.
  assert.equal(count, 0);
});

// ─── NIKE_DRAWER_CONTENT structure ────────────────────────────────────────

test('NIKE_DRAWER_CONTENT does not include Checkout button selectors', () => {
  const hasCheckout = NIKE_DRAWER_CONTENT.some((s) =>
    s.toLowerCase().includes('checkout'),
  );
  assert.equal(hasCheckout, false,
    'Checkout button is visible in Nike\'s empty bag drawer and must not signal a line item',
  );
});

test('nikeAdapter.confirmAddToCart returns failure when drawer shows only Checkout button', async () => {
  const page = new FakePage(PRODUCT_URL);
  // Simulate Nike bag drawer open with only a Checkout button — no line items.
  page.setSelectorVisible('[role="dialog"]:has-text("Bag")', true);
  page.setSelectorVisible('button:has-text("Checkout")', true);
  const { events, emit } = collectEvents();

  const result = await nikeAdapter.confirmAddToCart(page, emit, null);

  // Must NOT succeed just because the Checkout button is visible in the drawer.
  assert.equal(result.success, false);
  assert.ok(!result.signals.includes('nike_drawer_item'));
  assert.ok(!result.signals.includes('nike_probed_drawer_item'));
});
