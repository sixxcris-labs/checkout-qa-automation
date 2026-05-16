/**
 * Structured logger (pino) for the worker service.
 */
import { pino } from 'pino';
import { config } from './config.js';

export const logger = pino({
  level: config.LOG_LEVEL,
  base: { service: config.serviceName, workerId: config.workerId },
  transport:
    config.NODE_ENV === 'development'
      ? { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:standard' } }
      : undefined,
  redact: {
    // The worker handles test contact data — keep PII-ish fields out of logs.
    paths: ['*.contact.email', '*.contact.phone', '*.contact.address1', '*.password'],
    censor: '[redacted]',
  },
});
