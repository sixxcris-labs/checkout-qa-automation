/**
 * page-snapshot.test.mjs — unit tests for redactSnapshotText and redactSnapshot.
 *
 * Browser-side DOM collection isn't exercised here — that needs Playwright and
 * is covered by the worker's integration suite. These tests pin the redaction
 * patterns, which are the security-critical bit of this file.
 *
 * Run with: node --test (build the package first with `npm run build`).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { redactSnapshotText, redactSnapshot } from '../../../dist/ai/page-snapshot.js';

test('redactSnapshotText strips obvious 16-digit card numbers', () => {
  const out = redactSnapshotText('Pay with 4111 1111 1111 1111 today');
  assert.match(out, /\[REDACTED_CARD\]/);
  assert.doesNotMatch(out, /4111/);
});

test('redactSnapshotText strips card numbers with dashes', () => {
  const out = redactSnapshotText('card 4111-1111-1111-1111 expires');
  assert.match(out, /\[REDACTED_CARD\]/);
});

test('redactSnapshotText strips email addresses', () => {
  const out = redactSnapshotText('Send to qa-test@example.com please');
  assert.match(out, /\[REDACTED_EMAIL\]/);
  assert.doesNotMatch(out, /qa-test/);
});

test('redactSnapshotText strips US SSN-shaped strings', () => {
  const out = redactSnapshotText('SSN 123-45-6789 on file');
  assert.match(out, /\[REDACTED_SSN\]/);
});

test('redactSnapshotText strips CVV-style strings', () => {
  const out = redactSnapshotText('CVV: 123 or Security code 4567');
  assert.match(out, /\[REDACTED_CVV\]/);
  assert.doesNotMatch(out, /\b123\b|\b4567\b/);
});

test('redactSnapshotText leaves ordinary product text alone', () => {
  const out = redactSnapshotText('Size US 9 — Add to Bag — $120');
  assert.equal(out, 'Size US 9 — Add to Bag — $120');
});

test('redactSnapshot redacts visibleText, headings, buttons, links', () => {
  /** @type {import('../../../dist/ai/page-snapshot.js').PageSnapshot} */
  const snap = {
    url: 'https://store.example/products/x',
    title: 'X',
    visibleText: 'Email me at qa@example.com when 4111 1111 1111 1111 ships',
    headings: [{ level: 1, text: 'Welcome qa@example.com' }],
    buttons: [
      {
        text: 'Pay 4111111111111111',
        ariaLabel: 'pay qa@example.com',
        role: null,
        disabled: false,
        visible: true,
        primaryClass: 'btn',
        hintSelector: null,
      },
    ],
    inputs: [],
    links: [{ text: 'Contact qa@example.com', href: '/contact' }],
    meta: {
      collectionDurationMs: 1,
      truncated: false,
      iframeCount: 0,
      hasVisibleDialog: false,
    },
  };

  const out = redactSnapshot(snap);
  assert.match(out.visibleText, /\[REDACTED_EMAIL\]/);
  assert.match(out.visibleText, /\[REDACTED_CARD\]/);
  assert.match(out.headings[0].text, /\[REDACTED_EMAIL\]/);
  assert.match(out.buttons[0].text, /\[REDACTED_CARD\]/);
  assert.match(out.buttons[0].ariaLabel, /\[REDACTED_EMAIL\]/);
  assert.match(out.links[0].text, /\[REDACTED_EMAIL\]/);
});
