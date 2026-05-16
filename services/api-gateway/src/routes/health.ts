/**
 * /healthz — liveness + readiness probe.
 *
 * Reports the gateway as `ok` if it can reach the orchestrator, `degraded`
 * otherwise. Load balancers and `docker compose` healthchecks hit this.
 * Intentionally unauthenticated (see middleware/apiKeyAuth).
 */
import { Router } from 'express';
import type { HealthResponse } from '@checkout-qa/shared';
import { config } from '../lib/config.js';
import { orchestratorClient } from '../lib/orchestrator-client.js';

export const healthRouter = Router();

healthRouter.get('/healthz', async (req, res) => {
  const checks: Record<string, 'ok' | 'fail'> = { orchestrator: 'ok' };

  try {
    await orchestratorClient.health(req.correlationId);
  } catch {
    checks.orchestrator = 'fail';
  }

  const allOk = Object.values(checks).every((c) => c === 'ok');
  const body: HealthResponse = {
    status: allOk ? 'ok' : 'degraded',
    service: config.serviceName,
    version: config.version,
    checks,
  };
  res.status(allOk ? 200 : 503).json(body);
});
