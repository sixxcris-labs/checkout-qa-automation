/**
 * Postgres connection pool. One shared pool per process.
 */
import pg from 'pg';
import { config } from './config.js';
import { logger } from './logger.js';

export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  // Conservative defaults; tune per environment.
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

pool.on('error', (err) => {
  // An idle client errored — log it but don't crash; the pool will recover.
  logger.error({ err }, 'Unexpected error on idle Postgres client');
});

/** Verify connectivity at boot. Throws if the DB is unreachable. */
export async function assertDbReachable(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('SELECT 1');
    logger.info('Postgres connection OK');
  } finally {
    client.release();
  }
}

export async function closePool(): Promise<void> {
  await pool.end();
}
