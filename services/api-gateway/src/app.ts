/**
 * Express app assembly. Kept separate from index.ts so tests can import
 * `buildApp()` without binding a port.
 */
import express from 'express';
import cors from 'cors';
import { pinoHttp } from 'pino-http';
import { config } from './lib/config.js';
import { logger } from './lib/logger.js';
import {
  correlationId,
  apiKeyAuth,
  errorHandler,
  notFound,
} from './middleware/index.js';
import { jobsRouter } from './routes/jobs.js';
import { healthRouter } from './routes/health.js';

export function buildApp() {
  const app = express();

  // Trust the first proxy hop (load balancer) for correct client IPs.
  app.set('trust proxy', 1);

  // --- Cross-cutting middleware -------------------------------------------
  app.use(correlationId);
  app.use(
    pinoHttp({
      logger,
      // Reuse the correlationId we already assigned.
      genReqId: (req) => (req as express.Request).correlationId,
      customProps: (req) => ({ correlationId: (req as express.Request).correlationId }),
    }),
  );
  app.use(
    cors({
      origin: config.CORS_ORIGINS,
      methods: ['GET', 'POST'],
      allowedHeaders: ['content-type', 'x-api-key', 'x-correlation-id'],
    }),
  );
  app.use(express.json({ limit: '64kb' }));
  app.use(apiKeyAuth);

  // --- Routes -------------------------------------------------------------
  app.use('/', healthRouter);
  app.use('/v1/jobs', jobsRouter);

  // --- Tail middleware ----------------------------------------------------
  app.use(notFound);
  app.use(errorHandler);

  return app;
}
