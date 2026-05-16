/**
 * Redis connection. Used for the job queue and worker coordination.
 *
 * The MVP queue is a simple Redis list (LPUSH / BRPOPLPUSH) — see queue/job-queue.ts.
 * Swap for BullMQ or RabbitMQ when you need retries-with-backoff, delayed jobs,
 * priorities, and a dashboard. See docs/ARCHITECTURE.md "Queue: trade-offs".
 */
import { Redis } from 'ioredis';
import { config } from './config.js';
import { logger } from './logger.js';

export const redis = new Redis(config.REDIS_URL, {
  // Fail fast instead of buffering commands forever if Redis is down.
  maxRetriesPerRequest: 3,
  lazyConnect: false,
});

redis.on('connect', () => logger.info('Redis connection OK'));
redis.on('error', (err) => logger.error({ err }, 'Redis error'));

export async function assertRedisReachable(): Promise<void> {
  const pong = await redis.ping();
  if (pong !== 'PONG') {
    throw new Error(`Unexpected Redis PING response: ${pong}`);
  }
}

export async function closeRedis(): Promise<void> {
  await redis.quit();
}
