/**
 * Structured logger (pino) for the orchestrator service.
 */
import { pino } from 'pino';
import { config } from './config.js';

export const logger = pino({
  level: config.LOG_LEVEL,
  base: { service: config.serviceName },
  transport:
    config.NODE_ENV === 'development'
      ? { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:standard' } }
      : undefined,
  redact: {
    paths: ['*.password', '*.apiKey', 'input.contact.phone'],
    censor: '[redacted]',
  },
});
