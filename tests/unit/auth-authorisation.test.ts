/**
 * `isAuthorised()` — the fail-closed AND-allowlist contract.
 *
 * This is the only gate between a Google identity and the research record, so it
 * is tested against its stated contract rather than its current behaviour:
 *
 *   1. An address is admitted only when EVERY required condition is true. There
 *      is no single condition that grants access on its own — that is the whole
 *      point of requiring both the environment bootstrap list and the
 *      `operator_allowlist` table.
 *   2. Failure of any kind — absent email, unreadable database, unknown role —
 *      denies. An unavailable dependency must never become an open door.
 *   3. When the outer gate refuses, no database query is issued at all. An
 *      unauthenticated caller must not be able to make this process talk to
 *      Postgres.
 *
 * No database is used: '../../src/lib/db' is mocked and every assertion checks
 * the SQL text, the parameters, or the returned decision.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { sqlMock } = vi.hoisted(() => ({ sqlMock: vi.fn() }))

vi.mock('../../src/lib/db', () => ({
  sql: sqlMock,
  sqlOne: vi.fn(),
}))

import { isAuthorised } from '../../src/lib/auth'

const OPERATOR = 'mike@onlinebusiness.com'
const STRANGER = 'attacker@example.com'

/** The allowlist SELECT; the count query is the second call when it happens. */
function roleQuery(): [string, unknown[]] {
  return sqlMock.mock.calls[0] as [string, unknown[]]
}

/** A DB whose allowlist contains `email` with `role`, and is otherwise empty. */
function allowlistContaining(role: 'reviewer' | 'operator') {
  return async (text: string) =>
    /FROM operator_allowlist/.test(text) && /SELECT role/.test(text)
      ? [{ role }]
      : [{ n: '1' }]
}

/** A DB whose allowlist has no matching live row. `n` is the live row count. */
function emptyAllowlist(n = '1') {
  return async (text: string) =>
    /SELECT role/.test(text) ? [] : [{ n }]
}

const originalAllowed = process.env.ADMIN_ALLOWED_EMAILS

beforeEach(() => {
  sqlMock.mockReset()
  process.env.ADMIN_ALLOWED_EMAILS = OPERATOR
})

afterEach(() => {
  vi.restoreAllMocks()
  if (originalAllowed === undefined) delete process.env.ADMIN_ALLOWED_EMAILS
  else process.env.ADMIN_ALLOWED_EMAILS = originalAllowed
})

describe('no identity to authorise', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['empty string', ''],
  ])('denies %s without querying the database', async (_label, email) => {
    const result = await isAuthorised(email)

    expect(result).toEqual({ allowed: false, role: null })
    expect(sqlMock).not.toHaveBeenCalled()
  })

  it('denies a whitespace-only address without querying the database', async () => {
    const result = await isAuthorised('   ')

    expect(result).toEqual({ allowed: false, role: null })
    expect(sqlMock).not.toHaveBeenCalled()
  })

  it.each([
    ['no @ sign', 'notanemail'],
    ['a comma-injected second address', `${STRANGER},${OPERATOR}`],
    ['leading/trailing junk', `<${STRANGER}>`],
  ])('denies a malformed address (%s)', async (_label, email) => {
    const result = await isAuthorised(email)

    expect(result).toEqual({ allowed: false, role: null })
    expect(sqlMock).not.toHaveBeenCalled()
  })
})

describe('environment bootstrap gate runs before any database read', () => {
  it('refuses an address absent from the bootstrap list with zero queries', async () => {
    const result = await isAuthorised(STRANGER)

    expect(result).toEqual({ allowed: false, role: null })
    expect(sqlMock).not.toHaveBeenCalled()
  })

  it('refuses an address that merely resembles an allowed one', async () => {
    const result = await isAuthorised('mike@onlinebusiness.com.evil.test')

    expect(result).toEqual({ allowed: false, role: null })
    expect(sqlMock).not.toHaveBeenCalled()
  })

  it('does not reach the database even when the database would allow it', async () => {
    sqlMock.mockImplementation(allowlistContaining('operator'))

    const result = await isAuthorised(STRANGER)

    expect(result.allowed).toBe(false)
    expect(sqlMock).not.toHaveBeenCalled()
  })

  it('refuses everyone when the bootstrap list is unset — a DB row alone is never enough', async () => {
    delete process.env.ADMIN_ALLOWED_EMAILS
    sqlMock.mockImplementation(allowlistContaining('operator'))

    const result = await isAuthorised(OPERATOR)

    expect(result).toEqual({ allowed: false, role: null })
    expect(sqlMock).not.toHaveBeenCalled()
  })

  it('refuses everyone when the bootstrap list is empty or whitespace', async () => {
    sqlMock.mockImplementation(allowlistContaining('operator'))

    for (const value of ['', '   ', ',,', ' , ']) {
      sqlMock.mockClear()
      process.env.ADMIN_ALLOWED_EMAILS = value

      const result = await isAuthorised(OPERATOR)

      expect(result).toEqual({ allowed: false, role: null })
      expect(sqlMock).not.toHaveBeenCalled()
    }
  })
})

describe('address normalisation', () => {
  it('accepts a case- and whitespace-varied form of an allowed address', async () => {
    sqlMock.mockImplementation(allowlistContaining('operator'))

    const result = await isAuthorised('  MiKe@OnlineBusiness.COM  ')

    expect(result).toEqual({ allowed: true, role: 'operator' })
  })

  it('passes the normalised address as a bound parameter, never inlined', async () => {
    sqlMock.mockImplementation(allowlistContaining('reviewer'))

    await isAuthorised('  MiKe@OnlineBusiness.COM  ')

    const [text, params] = roleQuery()
    expect(params).toEqual([OPERATOR])
    expect(text).toContain('$1')
    expect(text).not.toContain(OPERATOR)
  })

  it('matches the allowlist row case-insensitively in SQL as well', async () => {
    sqlMock.mockImplementation(allowlistContaining('reviewer'))

    await isAuthorised(OPERATOR)

    const [text] = roleQuery()
    expect(text).toMatch(/lower\(email\)\s*=\s*lower\(\$1\)/)
  })
})

describe('database allowlist state', () => {
  it('admits a live reviewer row as reviewer', async () => {
    sqlMock.mockImplementation(allowlistContaining('reviewer'))

    expect(await isAuthorised(OPERATOR)).toEqual({
      allowed: true,
      role: 'reviewer',
    })
  })

  it('admits a live operator row as operator', async () => {
    sqlMock.mockImplementation(allowlistContaining('operator'))

    expect(await isAuthorised(OPERATOR)).toEqual({
      allowed: true,
      role: 'operator',
    })
  })

  it('issues exactly one query when a live row is found', async () => {
    sqlMock.mockImplementation(allowlistContaining('operator'))

    await isAuthorised(OPERATOR)

    expect(sqlMock).toHaveBeenCalledTimes(1)
  })

  it('excludes revoked rows in SQL, so a revoked operator cannot match', async () => {
    sqlMock.mockImplementation(allowlistContaining('operator'))

    await isAuthorised(OPERATOR)

    const [text] = roleQuery()
    expect(text).toMatch(/revoked_at IS NULL/)
  })

  it('denies when the address has no live row and other operators exist', async () => {
    sqlMock.mockImplementation(emptyAllowlist('3'))

    expect(await isAuthorised(OPERATOR)).toEqual({ allowed: false, role: null })
  })

  it('denies when the row exists but carries no role', async () => {
    sqlMock.mockImplementation(async (text: string) =>
      /SELECT role/.test(text) ? [{ role: null }] : [{ n: '2' }],
    )

    expect(await isAuthorised(OPERATOR)).toEqual({ allowed: false, role: null })
  })

  it('counts only live rows when deciding the first-operator case', async () => {
    sqlMock.mockImplementation(emptyAllowlist('0'))

    await isAuthorised(OPERATOR)

    const [countText] = sqlMock.mock.calls[1] as [string, unknown[]]
    expect(countText).toMatch(/count\(\*\)/)
    expect(countText).toMatch(/revoked_at IS NULL/)
  })
})

describe('first-operator bootstrap is not a bypass', () => {
  it('admits a bootstrap-listed address as operator only while the table is empty', async () => {
    sqlMock.mockImplementation(emptyAllowlist('0'))

    expect(await isAuthorised(OPERATOR)).toEqual({
      allowed: true,
      role: 'operator',
    })
  })

  it('refuses once any live row exists, so revocation cannot be undone by it', async () => {
    sqlMock.mockImplementation(emptyAllowlist('1'))

    expect(await isAuthorised(OPERATOR)).toEqual({ allowed: false, role: null })
  })

  it('refuses a non-bootstrap address even when the table is empty', async () => {
    process.env.ADMIN_ALLOWED_EMAILS = `${OPERATOR},someone@example.com`
    sqlMock.mockImplementation(emptyAllowlist('0'))

    expect(await isAuthorised(STRANGER)).toEqual({ allowed: false, role: null })
    expect(sqlMock).not.toHaveBeenCalled()
  })

  it('treats a missing or unparsable count as "not empty" and refuses', async () => {
    for (const rows of [[], [{ n: null }], [{ n: '' }], [{ n: 'many' }]]) {
      sqlMock.mockReset()
      sqlMock.mockImplementation(async (text: string) =>
        /SELECT role/.test(text) ? [] : rows,
      )

      expect(await isAuthorised(OPERATOR)).toEqual({
        allowed: false,
        role: null,
      })
    }
  })
})

describe('database failure fails closed', () => {
  it('denies when the allowlist lookup rejects', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    sqlMock.mockRejectedValue(new Error('connection terminated'))

    expect(await isAuthorised(OPERATOR)).toEqual({ allowed: false, role: null })
  })

  it('denies when the count query rejects after an empty allowlist read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    sqlMock.mockImplementation(async (text: string) => {
      if (/SELECT role/.test(text)) return []
      throw new Error('connection terminated')
    })

    expect(await isAuthorised(OPERATOR)).toEqual({ allowed: false, role: null })
  })

  it('does not propagate the database error to the caller', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    sqlMock.mockRejectedValue(new Error('connection terminated'))

    await expect(isAuthorised(OPERATOR)).resolves.toBeDefined()
  })

  it('does not log the address it was asked about', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    sqlMock.mockRejectedValue(new Error('connection terminated'))

    await isAuthorised(OPERATOR)

    expect(logged).toHaveBeenCalled()
    const serialised = logged.mock.calls
      .flat()
      .map((arg) => (typeof arg === 'string' ? arg : String(arg)))
      .join(' ')
    expect(serialised).not.toContain(OPERATOR)
  })
})

describe('the returned decision carries nothing else', () => {
  it('returns exactly { allowed, role } when admitting', async () => {
    sqlMock.mockImplementation(allowlistContaining('operator'))

    const result = await isAuthorised(OPERATOR)

    expect(Object.keys(result).sort()).toEqual(['allowed', 'role'])
  })

  it('returns exactly { allowed, role } when refusing', async () => {
    const result = await isAuthorised(STRANGER)

    expect(Object.keys(result).sort()).toEqual(['allowed', 'role'])
  })

  it('never returns a role alongside a refusal', async () => {
    const refusals = [
      await isAuthorised(null),
      await isAuthorised(STRANGER),
      await (async () => {
        sqlMock.mockImplementation(emptyAllowlist('4'))
        return isAuthorised(OPERATOR)
      })(),
    ]

    for (const refusal of refusals) {
      expect(refusal.allowed).toBe(false)
      expect(refusal.role).toBeNull()
    }
  })
})
