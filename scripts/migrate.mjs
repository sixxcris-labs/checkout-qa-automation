#!/usr/bin/env node
/**
 * Minimal forward-only migration runner.
 *
 *   node scripts/migrate.mjs up      # apply pending migrations
 *   node scripts/migrate.mjs reset   # DEV ONLY: drop public schema, then apply all
 *
 * Reads DATABASE_URL from the environment (.env is loaded automatically).
 * Migration files live in db/migrations/ and run in filename order.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import process from 'node:process';

import pg from 'pg';
import { config as loadEnv } from 'dotenv';

loadEnv();

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, '..', 'db', 'migrations');

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error('✗ DATABASE_URL is not set. Copy .env.example to .env first.');
  process.exit(1);
}

const command = process.argv[2] ?? 'up';

/** @param {pg.Client} client */
async function ensureMigrationsTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

/** @param {pg.Client} client */
async function appliedVersions(client) {
  const { rows } = await client.query('SELECT version FROM schema_migrations');
  return new Set(rows.map((r) => r.version));
}

function migrationFiles() {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
}

/** @param {pg.Client} client */
async function runUp(client) {
  await ensureMigrationsTable(client);
  const done = await appliedVersions(client);
  const files = migrationFiles();
  const pending = files.filter((f) => !done.has(f));

  if (pending.length === 0) {
    console.log('✓ No pending migrations. Database is up to date.');
    return;
  }

  for (const file of pending) {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
    console.log(`→ Applying ${file} ...`);
    // Each migration runs in its own transaction.
    await client.query('BEGIN');
    try {
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
      await client.query('COMMIT');
      console.log(`  ✓ ${file}`);
    } catch (err) {
      await client.query('ROLLBACK');
      console.error(`  ✗ ${file} failed — rolled back.`);
      throw err;
    }
  }
  console.log(`✓ Applied ${pending.length} migration(s).`);
}

/** @param {pg.Client} client */
async function runReset(client) {
  if (process.env.NODE_ENV === 'production') {
    console.error('✗ Refusing to reset the database with NODE_ENV=production.');
    process.exit(1);
  }
  console.log('⚠ Dropping and recreating the public schema ...');
  await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runUp(client);
}

async function main() {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    if (command === 'up') {
      await runUp(client);
    } else if (command === 'reset') {
      await runReset(client);
    } else {
      console.error(`Unknown command "${command}". Use "up" or "reset".`);
      process.exit(1);
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error('✗ Migration failed:', err.message);
  process.exit(1);
});
