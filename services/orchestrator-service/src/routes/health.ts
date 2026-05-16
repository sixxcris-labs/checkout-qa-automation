/**
 * /healthz — reports DB + Redis reachability and current queue depth.
 */
import { Router } from 'express';
import type { HealthResponse } from '@checkout-qa/shared';
import { config } from '../lib/config.js';
import { pool } from '../lib/db.js';
import { redis } from '../lib/redis.js';
import { jobQueue } from '../queue/job-queue.js';

export const healthRouter = Router();

healthRouter.get('/healthz', async (_req, res) => {
  const checks: Record<string, 'ok' | 'fail'> = {};

  try {
    await pool.query('SELECT 1');
    checks.postgres = 'ok';
  } catch {
    checks.postgres = 'fail';
  }

  try {
    await redis.ping();
    checks.redis = 'ok';
  } catch {
    checks.redis = 'fail';
  }

  let queueDepth = -1;
  try {
    queueDepth = await jobQueue.depth();
  } catch {
    // depth lookup failed; redis check above will already show 'fail'.
  }

  const allOk = Object.values(checks).every((c) => c === 'ok');
  const body: HealthResponse & { queueDepth: number } = {
    status: allOk ? 'ok' : 'degraded',
    service: config.serviceName,
    version: config.version,
    checks,
    queueDepth,
  };
  res.status(allOk ? 200 : 503).json(body);
});
