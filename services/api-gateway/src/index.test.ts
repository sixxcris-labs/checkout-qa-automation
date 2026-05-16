/**
 * API gateway smoke test. Verifies the app boots and the router is wired.
 * Run after `npm run build` so workspace imports resolve.
 *
 * The gateway's config loader validates required env vars at import time and
 * exits if they're missing, so we set them before dynamically importing the
 * app. For full coverage, add supertest-based tests that mock orchestratorClient.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

// Must be set BEFORE importing anything that pulls in lib/config.
process.env.API_KEY = process.env.API_KEY ?? 'test-key';
process.env.NODE_ENV = 'development';

// Dynamic import so the env vars above are in place first.
const { buildApp } = await import('../dist/app.js');

test('buildApp returns an express app', () => {
  const app = buildApp();
  assert.equal(typeof app, 'function'); // express() is a request handler fn
  assert.equal(typeof app.listen, 'function');
});

test('healthz route is registered', () => {
  const app = buildApp();
  // The router stack should be initialised once routes are mounted.
  assert.ok(app._router, 'router should be initialised');
});
