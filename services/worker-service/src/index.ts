/**
 * Worker service entrypoint. Starts the queue consumer and wires graceful
 * shutdown so in-flight browser jobs finish cleanly.
 */
import { config } from './lib/config.js';
import { logger } from './lib/logger.js';
import { QueueConsumer } from './queue-consumer.js';
import { closeBrowser } from './automation/browser.js';
import { artifactRoot, ensureArtifactRoot } from './automation/artifacts.js';

const consumer = new QueueConsumer();

async function shutdown(signal: string) {
  logger.info({ signal, inFlight: consumer.inFlight }, 'Shutting down worker-service ...');
  try {
    await consumer.stop();
    await closeBrowser();
  } catch (err) {
    logger.error({ err }, 'Error during worker shutdown');
  }
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Don't let one unhandled rejection take the whole worker down silently.
process.on('unhandledRejection', (reason) => {
  logger.error({ reason }, 'Unhandled promise rejection');
});

logger.info(
  { workerId: config.workerId, env: config.NODE_ENV },
  'worker-service starting',
);
logger.info(
  { artifactRoot, cwd: process.cwd(), initCwd: process.env.INIT_CWD },
  'Worker artifact directory resolved',
);

ensureArtifactRoot()
  .then(() => consumer.start())
  .catch((err) => {
    logger.fatal({ err }, 'worker-service consumer crashed');
    process.exit(1);
  });
