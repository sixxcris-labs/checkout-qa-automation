import test from 'node:test';
import assert from 'node:assert/strict';

import { captureFinalStopScreenshot } from '../../dist/shopify/final-stop-artifact.js';

test('captureFinalStopScreenshot skips the checkpoint when screenshots are disabled', async () => {
  const calls = [];

  await captureFinalStopScreenshot(
    async (name) => {
      calls.push(['checkpoint', name]);
    },
    () => {
      calls.push(['event', 'artifact.final_stop_screenshot']);
    },
    false,
  );

  assert.deepEqual(calls, [['event', 'artifact.final_stop_screenshot']]);
});

test('captureFinalStopScreenshot captures the checkpoint when screenshots are enabled', async () => {
  const calls = [];

  await captureFinalStopScreenshot(
    async (name) => {
      calls.push(['checkpoint', name]);
    },
    () => {
      calls.push(['event', 'artifact.final_stop_screenshot']);
    },
    true,
  );

  assert.deepEqual(calls, [
    ['checkpoint', 'final-stop-before-place-order'],
    ['event', 'artifact.final_stop_screenshot'],
  ]);
});
