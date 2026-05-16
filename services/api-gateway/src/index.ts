/**
 * API gateway entrypoint. Binds the HTTP port and wires graceful shutdown.
 */
import { buildApp } from './app.js';
import { config } from './lib/config.js';
import { logger } from './lib/logger.js';

const app = buildApp();

const server = app.listen(config.API_GATEWAY_PORT, () => {
  logger.info(
    { port: config.API_GATEWAY_PORT, env: config.NODE_ENV },
    `api-gateway listening on :${config.API_GATEWAY_PORT}`,
  );
});

// Graceful shutdown — stop accepting connections, finish in-flight requests.
function shutdown(signal: string) {
  logger.info({ signal }, 'Shutting down api-gateway ...');
  server.close((err) => {
    if (err) {
      logger.error({ err }, 'Error during shutdown');
      process.exit(1);
    }
    process.exit(0);
  });
  // Hard cap so a hung connection can't block forever.
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
