# Database

Postgres 16. Stores job records and their lifecycle.

## Migrations

Plain `.sql` files in `migrations/`, applied in filename order by
[`scripts/migrate.mjs`](../scripts/migrate.mjs). Applied versions are tracked in the
`schema_migrations` table, so re-running is safe and idempotent.

```bash
npm run db:migrate     # apply all pending migrations
npm run db:reset       # DROP everything, recreate, re-migrate (DEV ONLY)
```

### Adding a migration

Create the next numbered file, e.g. `002_add_store_profiles.sql`. Keep each migration
forward-only and idempotent where possible (`CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF
NOT EXISTS`). The runner records the filename in `schema_migrations` once it succeeds.

## Schema overview

| Table               | Purpose                                                |
|---------------------|--------------------------------------------------------|
| `schema_migrations` | Tracks which migration files have been applied.        |
| `jobs`              | One row per checkout-QA / fingerprint-QA job.          |

`jobs.events` is an append-only JSONB array — the full timeline of one run. `jobs.input`
holds the original validated request. See `packages/shared/src/job.ts` for the
authoritative shape of both.

## Why TEXT + CHECK instead of native ENUMs

Adding a value to a Postgres `ENUM` is awkward to do safely inside a transaction across
versions. `TEXT` columns with `CHECK` constraints give the same validation guarantee and
a new status is just a one-line `ALTER ... DROP/ADD CONSTRAINT` migration.
