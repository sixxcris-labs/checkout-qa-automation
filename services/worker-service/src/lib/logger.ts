/**
 * Structured logger (pino) for the worker service.
 *
 * Built on the worker-local pino dependency so the shared package stays
 * lean (no pino dep there). Mirrors the backup logger's behaviour: pretty
 * transport in development, raw JSON elsewhere, PII-ish fields redacted.
 */
import { pino } from 'pino';
import { config } from './config.js';

export const logger = pino({
  level: config.LOG_LEVEL,
  base: { service: 'worker-service', workerId: config.workerId },
  transport:
    config.NODE_ENV === 'development'
      ? { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:standard' } }
      : undefined,
  redact: {
    // The worker handles test contact data — keep PII-ish fields out of logs.
    paths: [
      '*.contact.email',
      '*.contact.phone',
      '*.contact.address1',
      '*.password',
      '*.apiKey',
    ],
    censor: '[redacted]',
  },
});
