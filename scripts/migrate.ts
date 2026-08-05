/**
 * Migration runner.
 *
 * Plain, ordered SQL files applied inside a transaction and recorded with their
 * checksum. Portable to any PostgreSQL, which is a stated requirement: nothing
 * here depends on Neon specifically.
 *
 * Two properties matter more than convenience:
 *   1. A migration that has already run is never re-run.
 *   2. A migration file that CHANGED after being applied is a hard error, not a
 *      silent no-op. Editing applied history is how environments drift apart.
 *
 * Usage:  pnpm db:migrate            apply pending migrations
 *         pnpm db:migrate --status   report without applying
 */
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { closePool, getPool } from '../src/lib/db'

const MIGRATIONS_DIR = path.resolve(import.meta.dirname, '../migrations')

type MigrationFile = { name: string; sql: string; sha256: string }

function loadMigrations(): MigrationFile[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((name) => {
      const sql = readFileSync(path.join(MIGRATIONS_DIR, name), 'utf8')
      return {
        name,
        sql,
        sha256: createHash('sha256').update(sql).digest('hex'),
      }
    })
}

const LEDGER = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    name       TEXT PRIMARY KEY,
    sha256     TEXT NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )
`

async function main(): Promise<void> {
  const statusOnly = process.argv.includes('--status')
  const migrations = loadMigrations()
  const pool = getPool()

  await pool.query(LEDGER)

  const applied = new Map<string, string>(
    (
      await pool.query<{ name: string; sha256: string }>(
        'SELECT name, sha256 FROM schema_migrations',
      )
    ).rows.map((r) => [r.name, r.sha256]),
  )

  const drift = migrations.filter(
    (m) => applied.has(m.name) && applied.get(m.name) !== m.sha256,
  )
  if (drift.length > 0) {
    console.error(
      'Refusing to run: these migrations changed after they were applied.\n' +
        'Applied history is immutable — add a new migration instead.\n',
    )
    for (const m of drift) console.error(`  ${m.name}`)
    process.exitCode = 1
    return
  }

  const pending = migrations.filter((m) => !applied.has(m.name))

  if (statusOnly) {
    console.warn(`applied: ${applied.size}   pending: ${pending.length}`)
    for (const m of pending) console.warn(`  pending  ${m.name}`)
    return
  }

  if (pending.length === 0) {
    console.warn('migrate: nothing to do')
    return
  }

  for (const migration of pending) {
    const client = await pool.connect()
    try {
      // Each migration is its own transaction, so a failure leaves the earlier
      // ones applied and the failing one fully rolled back.
      await client.query('BEGIN')
      await client.query(migration.sql)
      await client.query(
        'INSERT INTO schema_migrations (name, sha256) VALUES ($1, $2)',
        [migration.name, migration.sha256],
      )
      await client.query('COMMIT')
      console.warn(`migrate: applied ${migration.name}`)
    } catch (error) {
      await client.query('ROLLBACK')
      console.error(`migrate: FAILED ${migration.name}`)
      throw error
    } finally {
      client.release()
    }
  }
}

main()
  .catch((error: unknown) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(() => closePool())
