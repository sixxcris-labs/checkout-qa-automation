import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import {
  resolveArtifactRoot,
  resolveRepoRoot,
  ArtifactCollector,
  shouldCaptureScreenshots,
} from '../../dist/automation/artifacts.js';

test('resolveRepoRoot prefers INIT_CWD when npm provides it', () => {
  const workerCwd = process.cwd();
  const repoRoot = path.resolve(workerCwd, '../..');

  assert.equal(
    resolveRepoRoot({
      cwd: workerCwd,
      initCwd: repoRoot,
    }),
    repoRoot,
  );
});

test('resolveRepoRoot falls back two levels up from worker-service cwd', () => {
  const workerCwd = process.cwd();
  const repoRoot = path.resolve(workerCwd, '../..');

  assert.equal(
    resolveRepoRoot({
      cwd: workerCwd,
      initCwd: undefined,
    }),
    repoRoot,
  );
});

test('resolveArtifactRoot anchors relative ARTIFACT_DIR to repo root', () => {
  const workerCwd = process.cwd();
  const repoRoot = path.resolve(workerCwd, '../..');

  assert.equal(
    resolveArtifactRoot('./artifacts', { cwd: workerCwd, initCwd: undefined }),
    path.join(repoRoot, 'artifacts'),
  );
  assert.equal(
    resolveArtifactRoot('artifacts', { cwd: workerCwd, initCwd: repoRoot }),
    path.join(repoRoot, 'artifacts'),
  );
});

test('ArtifactCollector writes each job under the resolved artifact root', () => {
  const artifactRoot = path.join(path.resolve(process.cwd(), '../..'), 'artifacts');
  const collector = new ArtifactCollector('job-123', artifactRoot);

  assert.equal(collector.relDir, 'job-123');
  assert.equal(collector.absDir, path.join(artifactRoot, 'job-123'));
  assert.equal(collector.tracePath, path.join(artifactRoot, 'job-123', 'trace.zip'));
});

test('ArtifactCollector creates a marker file in each job artifact directory', async () => {
  const artifactRoot = await mkdtemp(path.join(tmpdir(), 'checkout-artifacts-'));
  try {
    const collector = new ArtifactCollector('job-456', artifactRoot);

    await collector.init();

    const marker = await readFile(path.join(artifactRoot, 'job-456', '.artifact-root-check.txt'), 'utf8');
    assert.equal(marker, `Artifacts for job job-456 written at ${path.join(artifactRoot, 'job-456')}\n`);
  } finally {
    await rm(artifactRoot, { recursive: true, force: true });
  }
});

test('shouldCaptureScreenshots defaults off unless enabled by env', () => {
  const originalCapture = process.env.CAPTURE_SCREENSHOTS;
  const originalDebug = process.env.DEBUG_ARTIFACTS;

  try {
    delete process.env.CAPTURE_SCREENSHOTS;
    delete process.env.DEBUG_ARTIFACTS;
    assert.equal(shouldCaptureScreenshots(), false);

    process.env.CAPTURE_SCREENSHOTS = 'true';
    assert.equal(shouldCaptureScreenshots(), true);

    delete process.env.CAPTURE_SCREENSHOTS;
    process.env.DEBUG_ARTIFACTS = 'true';
    assert.equal(shouldCaptureScreenshots(), true);
  } finally {
    if (originalCapture === undefined) delete process.env.CAPTURE_SCREENSHOTS;
    else process.env.CAPTURE_SCREENSHOTS = originalCapture;

    if (originalDebug === undefined) delete process.env.DEBUG_ARTIFACTS;
    else process.env.DEBUG_ARTIFACTS = originalDebug;
  }
});
