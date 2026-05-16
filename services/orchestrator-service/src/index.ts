/**
 * Orchestrator entrypoint. Verifies DB + Redis connectivity at boot, binds the
 * HTTP port, and wires graceful shutdown.
 */
import { buildApp } from './app.js';
import { config } from './lib/config.js';
import { logger } from './lib/logger.js';
import { assertDbReachable, closePool } from './lib/db.js';
import { assertRedisReachable, closeRedis } from './lib/redis.js';

async function main() {
  // Fail fast if our backing stores aren't reachable.
  await assertDbReachable();
  await assertRedisReachable();

  const app = buildApp();
  const server = app.listen(config.ORCHESTRATOR_PORT, () => {
    logger.info(
      { port: config.ORCHESTRATOR_PORT, env: config.NODE_ENV },
      `orchestrator-service listening on :${config.ORCHESTRATOR_PORT}`,
    );
  });

  async function shutdown(signal: string) {
    logger.info({ signal }, 'Shutting down orchestrator-service ...');
    server.close(async () => {
      try {
        await closeRedis();
        await closePool();
      } catch (err) {
        logger.error({ err }, 'Error closing connections');
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  logger.fatal({ err }, 'orchestrator-service failed to start');
  process.exit(1);
});
