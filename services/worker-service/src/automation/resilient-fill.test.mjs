import test from 'node:test';
import assert from 'node:assert/strict';

import { resilientFill, isCoveredFillError } from '../../dist/automation/resilient-fill.js';

class FakeElementHandle {
  constructor(locator) {
    this.locator = locator;
  }
}

class FakeLocator {
  constructor() {
    this.value = '';
    this.calls = [];
    this.fillAttempts = 0;
  }

  first() {
    return this;
  }

  async scrollIntoViewIfNeeded() {
    this.calls.push(['scrollIntoViewIfNeeded']);
  }

  async fill(value, options = {}) {
    this.calls.push(['fill', value, options]);
    this.fillAttempts += 1;
    if (this.fillAttempts === 1) {
      throw new Error('Element is covered: city field');
    }
    this.value = value;
  }

  async click(options = {}) {
    this.calls.push(['click', options]);
  }

  async inputValue() {
    return this.value;
  }

  async elementHandle() {
    return new FakeElementHandle(this);
  }

  async evaluate(fn) {
    return fn({ tagName: 'INPUT' });
  }
}

class FakeKeyboard {
  constructor() {
    this.keys = [];
  }

  async press(key) {
    this.keys.push(key);
  }
}

class FakePage {
  constructor() {
    this.keyboard = new FakeKeyboard();
    this.waits = [];
  }

  async waitForTimeout(ms) {
    this.waits.push(ms);
  }

  async evaluate(_fn, payload) {
    payload.el.locator.value = payload.val;
  }
}

function collectEvents() {
  const events = [];
  return {
    events,
    emit: (event) => events.push(event),
  };
}

test('isCoveredFillError recognises covered and pointer-intercept errors', () => {
  assert.equal(isCoveredFillError(new Error('Element is covered: city field')), true);
  assert.equal(isCoveredFillError(new Error('overlay intercepts pointer events')), true);
  assert.equal(isCoveredFillError(new Error('field detached')), false);
});

test('resilientFill retries covered input by closing overlays and forcing focus', async () => {
  const page = new FakePage();
  const locator = new FakeLocator();
  const { events, emit } = collectEvents();

  await resilientFill(page, locator, emit, { label: 'city field', value: 'Houston' });

  assert.equal(locator.value, 'Houston');
  assert.deepEqual(page.keyboard.keys, ['Escape', 'Escape']);
  assert.deepEqual(page.waits, [300, 300]);
  assert.equal(locator.calls[0][0], 'scrollIntoViewIfNeeded');
  assert.equal(locator.calls.some((call) => call[0] === 'click' && call[1].force === true), true);
  assert.equal(events.some((event) => event.step === 'fill.retry.covered'), true);
  assert.equal(events.some((event) => event.step === 'fill.retry.escape_overlay'), true);
  assert.equal(events.some((event) => event.step === 'fill.retry.force'), true);
  assert.equal(events.at(-1).step, 'fill.retry.success');
});
