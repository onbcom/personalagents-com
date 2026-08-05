/**
 * Database access.
 *
 * A thin, typed wrapper over `pg`. Deliberately not an ORM: the schema encodes
 * safety rules as constraints and grants (see migrations/), and hand-written SQL
 * keeps those rules visible at the call site instead of behind a query builder.
 *
 * Every query goes through `sql()`, which is parameterised only. There is no
 * string-concatenation escape hatch, so an injection has nowhere to enter.
 */
import { Pool, type PoolClient, type QueryResultRow } from 'pg'

let pool: Pool | null = null

/** Fails at call time, not import time, so the build runs without a database. */
function connectionString(): string {
  const url = process.env.DATABASE_URL
  if (!url) {
    throw new Error(
      'DATABASE_URL is not set. The application cannot reach Neon. See .env.example.',
    )
  }
  return url
}

export function getPool(): Pool {
  if (pool) return pool

  pool = new Pool({
    connectionString: connectionString(),
    // Neon terminates idle connections; keeping the pool small and short-lived
    // suits a serverless deployment where many instances share the database.
    max: Number(process.env.DATABASE_POOL_MAX ?? 5),
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    // Neon requires TLS. Verification is on by default; this only makes the
    // requirement explicit so a future change cannot quietly disable it.
    ssl: { rejectUnauthorized: true },
  })

  pool.on('error', (error) => {
    // An idle client erroring must not take the process down.
    console.error('[db] idle client error', error)
  })

  return pool
}

/**
 * Runs a parameterised query.
 *
 * `text` must be a literal SQL string with $1-style placeholders. Never
 * interpolate a value into it — pass it in `params`.
 */
export async function sql<T extends QueryResultRow>(
  text: string,
  params: readonly unknown[] = [],
): Promise<T[]> {
  const result = await getPool().query<T>(text, params as unknown[])
  return result.rows
}

/** Runs a query expected to return exactly one row. */
export async function sqlOne<T extends QueryResultRow>(
  text: string,
  params: readonly unknown[] = [],
): Promise<T | null> {
  const rows = await sql<T>(text, params)
  return rows[0] ?? null
}

/**
 * Runs `fn` inside a transaction, rolling back on any throw.
 *
 * Neon supports interactive transactions over a pooled connection, so the
 * multi-statement invariants this schema relies on (lease-then-update,
 * approve-then-audit) are enforceable atomically.
 */
export async function transaction<T>(
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    try {
      await client.query('ROLLBACK')
    } catch (rollbackError) {
      console.error('[db] rollback failed', rollbackError)
    }
    throw error
  } finally {
    client.release()
  }
}

/** Closes the pool. Used by scripts and tests, not by request handlers. */
export async function closePool(): Promise<void> {
  if (!pool) return
  await pool.end()
  pool = null
}
