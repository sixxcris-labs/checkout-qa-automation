/**
 * Cross-cutting Express middleware: correlation id, API-key auth, and the
 * global error handler that maps everything to the shared ApiError shape.
 */
import type { Request, Response, NextFunction } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ZodError } from 'zod';
import type { ApiError } from '@checkout-qa/shared';
import { config } from '../lib/config.js';
import { logger } from '../lib/logger.js';
import { OrchestratorError } from '../lib/orchestrator-client.js';

/** Augment Express Request with our per-request fields. */
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      correlationId: string;
    }
  }
}

/**
 * Attaches a correlationId to every request — taken from the inbound
 * `x-correlation-id` header if present (so the web app can supply one),
 * otherwise generated. Echoed back on the response for client-side tracing.
 */
export function correlationId(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header('x-correlation-id');
  req.correlationId = incoming && incoming.length > 0 ? incoming : uuidv4();
  res.setHeader('x-correlation-id', req.correlationId);
  next();
}

/**
 * Static API-key auth.
 *
 * NOTE: This is a development-grade guard. Before production, swap for proper
 * auth (OIDC/JWT, per-tenant keys, rate limiting). See docs/ARCHITECTURE.md.
 * `/healthz` is intentionally left unauthenticated for load balancers.
 */
export function apiKeyAuth(req: Request, res: Response, next: NextFunction): void {
  if (req.path === '/healthz') {
    next();
    return;
  }

  const provided = req.header('x-api-key');
  if (!provided || provided !== config.API_KEY) {
    const body: ApiError = {
      error: {
        code: 'UNAUTHORIZED',
        message: 'Missing or invalid API key.',
        correlationId: req.correlationId,
      },
    };
    res.status(401).json(body);
    return;
  }
  next();
}

/** 404 handler for unmatched routes. */
export function notFound(req: Request, res: Response): void {
  const body: ApiError = {
    error: {
      code: 'NOT_FOUND',
      message: `No route for ${req.method} ${req.path}`,
      correlationId: req.correlationId,
    },
  };
  res.status(404).json(body);
}

/**
 * Global error handler. Maps known error types to clean ApiError responses.
 * Express identifies this as an error handler by its 4-arg signature.
 */
export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  const correlationId = req.correlationId;

  // Zod validation failure -> 400 with field details.
  if (err instanceof ZodError) {
    const body: ApiError = {
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Request validation failed.',
        details: err.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
        correlationId,
      },
    };
    res.status(400).json(body);
    return;
  }

  // Pass-through from the orchestrator -> preserve its status & code.
  if (err instanceof OrchestratorError) {
    const body: ApiError = {
      error: { code: err.code, message: err.message, correlationId },
    };
    res.status(err.status).json(body);
    return;
  }

  // Anything else -> 500, and don't leak internals to the client.
  logger.error({ correlationId, err }, 'Unhandled error in request');
  const body: ApiError = {
    error: {
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred.',
      correlationId,
    },
  };
  res.status(500).json(body);
}
