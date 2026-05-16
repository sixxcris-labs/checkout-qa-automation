/**
 * Express app assembly for the orchestrator. Separate from index.ts so tests
 * can import buildApp() without binding a port or opening connections.
 */
import express from 'express';
import { pinoHttp } from 'pino-http';
import { v4 as uuidv4 } from 'uuid';
import type { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import type { ApiError } from '@checkout-qa/shared';
import { logger } from './lib/logger.js';
import { internalRouter } from './routes/internal.js';
import { healthRouter } from './routes/health.js';
import { JobServiceError } from './lib/job-service.js';

/** Global error handler — maps domain errors to the shared ApiError shape. */
function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  const correlationId = req.header('x-correlation-id') ?? 'unknown';

  if (err instanceof ZodError) {
    const body: ApiError = {
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Request validation failed.',
        details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        correlationId,
      },
    };
    res.status(400).json(body);
    return;
  }

  if (err instanceof JobServiceError) {
    const body: ApiError = {
      error: { code: err.code, message: err.message, correlationId },
    };
    res.status(err.status).json(body);
    return;
  }

  logger.error({ correlationId, err }, 'Unhandled error in orchestrator request');
  const body: ApiError = {
    error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.', correlationId },
  };
  res.status(500).json(body);
}

export function buildApp() {
  const app = express();

  // Ensure every request carries a correlationId for tracing.
  app.use((req, res, next) => {
    const incoming = req.header('x-correlation-id');
    const id = incoming && incoming.length > 0 ? incoming : uuidv4();
    req.headers['x-correlation-id'] = id;
    res.setHeader('x-correlation-id', id);
    next();
  });

  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => req.headers['x-correlation-id'] as string,
      customProps: (req) => ({ correlationId: req.headers['x-correlation-id'] }),
    }),
  );
  app.use(express.json({ limit: '64kb' }));

  app.use('/', healthRouter);
  app.use('/internal', internalRouter);

  // 404
  app.use((req, res) => {
    const body: ApiError = {
      error: {
        code: 'NOT_FOUND',
        message: `No route for ${req.method} ${req.path}`,
        correlationId: (req.headers['x-correlation-id'] as string) ?? 'unknown',
      },
    };
    res.status(404).json(body);
  });

  app.use(errorHandler);

  return app;
}
