/**
 * Structured logger (pino). One logger per service; child loggers carry
 * the correlationId so every line for a request can be traced together.
 */
import { pino } from 'pino';
import { config } from './config.js';

export const logger = pino({
  level: config.LOG_LEVEL,
  base: { service: config.serviceName },
  // Pretty output in dev; raw JSON in staging/production for log shippers.
  transport:
    config.NODE_ENV === 'development'
      ? { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:standard' } }
      : undefined,
  // Never log secrets or full card-like data even if it sneaks into an object.
  redact: {
    paths: ['req.headers.authorization', 'req.headers["x-api-key"]', '*.password', '*.apiKey'],
    censor: '[redacted]',
  },
});
