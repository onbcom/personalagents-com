/**
 * PgAdapter tests.
 *
 * No database: '../../src/lib/db' is mocked, and every assertion checks the
 * SQL text and parameters the adapter issues (or the object it returns),
 * never a real Postgres round trip.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { sqlMock, sqlOneMock } = vi.hoisted(() => ({
  sqlMock: vi.fn(),
  sqlOneMock: vi.fn(),
}))

vi.mock('../../src/lib/db', () => ({
  sql: sqlMock,
  sqlOne: sqlOneMock,
}))

import { PgAdapter } from '../../src/lib/auth-adapter'

beforeEach(() => {
  sqlMock.mockReset()
  sqlOneMock.mockReset()
})

describe('createUser', () => {
  it('maps emailVerified to the email_verified column and back to a Date', async () => {
    const verifiedAt = new Date('2026-01-15T00:00:00.000Z')
    sqlOneMock.mockResolvedValue({
      id: 'u1',
      name: 'Ada',
      email: 'ada@example.com',
      email_verified: verifiedAt,
      image: null,
    })

    const adapter = PgAdapter()
    const user = await adapter.createUser!({
      name: 'Ada',
      email: 'ada@example.com',
      emailVerified: verifiedAt,
      image: null,
    } as never)

    const [text, params] = sqlOneMock.mock.calls[0] as [string, unknown[]]
    expect(text).toMatch(/INSERT INTO users/)
    expect(params).toEqual(['Ada', 'ada@example.com', verifiedAt, null])

    expect(user.emailVerified).toBeInstanceOf(Date)
    expect(user.emailVerified).toEqual(verifiedAt)
    expect(user).not.toHaveProperty('email_verified')
  })
})

describe('getUserByEmail', () => {
  it('looks up case-insensitively via lower(email) = lower($1)', async () => {
    sqlOneMock.mockResolvedValue(null)

    const adapter = PgAdapter()
    const result = await adapter.getUserByEmail!('Ada@Example.com')

    const [text, params] = sqlOneMock.mock.calls[0] as [string, unknown[]]
    expect(text).toMatch(/lower\(email\)\s*=\s*lower\(\$1\)/)
    expect(params).toEqual(['Ada@Example.com'])
    expect(result).toBeNull()
  })
})

describe('getSessionAndUser', () => {
  it('issues exactly one joined query and returns null when absent', async () => {
    sqlOneMock.mockResolvedValue(null)

    const adapter = PgAdapter()
    const result = await adapter.getSessionAndUser!('missing-token')

    expect(sqlOneMock).toHaveBeenCalledTimes(1)
    const [text] = sqlOneMock.mock.calls[0] as [string, unknown[]]
    expect(text).toMatch(/JOIN users/)
    expect(text).toMatch(/FROM sessions/)
    expect(result).toBeNull()
  })

  it('returns { session, user } with Date fields when found', async () => {
    const expires = new Date('2026-02-01T00:00:00.000Z')
    const emailVerified = new Date('2026-01-01T00:00:00.000Z')
    sqlOneMock.mockResolvedValue({
      session_token: 'tok',
      user_id: 'u1',
      expires,
      user_id_col: 'u1',
      user_name: 'Ada',
      user_email: 'ada@example.com',
      user_email_verified: emailVerified,
      user_image: null,
    })

    const adapter = PgAdapter()
    const result = await adapter.getSessionAndUser!('tok')

    expect(sqlOneMock).toHaveBeenCalledTimes(1)
    expect(result).not.toBeNull()
    expect(result!.session).toEqual({
      sessionToken: 'tok',
      userId: 'u1',
      expires,
    })
    expect(result!.session.expires).toBeInstanceOf(Date)
    expect(result!.user.emailVerified).toBeInstanceOf(Date)
    expect(result!.user).toEqual({
      id: 'u1',
      name: 'Ada',
      email: 'ada@example.com',
      emailVerified,
      image: null,
    })
  })
})

describe('useVerificationToken', () => {
  it('uses a single DELETE ... RETURNING statement', async () => {
    const expires = new Date('2026-03-01T00:00:00.000Z')
    sqlOneMock.mockResolvedValue({
      identifier: 'ada@example.com',
      token: 'abc123',
      expires,
    })

    const adapter = PgAdapter()
    const result = await adapter.useVerificationToken!({
      identifier: 'ada@example.com',
      token: 'abc123',
    })

    expect(sqlOneMock).toHaveBeenCalledTimes(1)
    const [text, params] = sqlOneMock.mock.calls[0] as [string, unknown[]]
    expect(text).toMatch(/DELETE FROM verification_token/)
    expect(text).toMatch(/RETURNING/)
    expect(params).toEqual(['ada@example.com', 'abc123'])
    expect(result).toEqual({
      identifier: 'ada@example.com',
      token: 'abc123',
      expires,
    })
    expect(result!.expires).toBeInstanceOf(Date)
  })

  it('returns null when the token does not exist (already used or never issued)', async () => {
    sqlOneMock.mockResolvedValue(null)

    const adapter = PgAdapter()
    const result = await adapter.useVerificationToken!({
      identifier: 'ada@example.com',
      token: 'nope',
    })

    expect(result).toBeNull()
  })
})

describe('createSession / deleteSession row mapping', () => {
  it('createSession maps session_token/user_id columns to sessionToken/userId', async () => {
    const expires = new Date('2026-04-01T00:00:00.000Z')
    sqlOneMock.mockResolvedValue({
      session_token: 'newtok',
      user_id: 'u2',
      expires,
    })

    const adapter = PgAdapter()
    const session = await adapter.createSession!({
      sessionToken: 'newtok',
      userId: 'u2',
      expires,
    })

    expect(session).toEqual({ sessionToken: 'newtok', userId: 'u2', expires })
    expect(session.expires).toBeInstanceOf(Date)
  })

  it('deleteSession issues a DELETE ... RETURNING and maps the deleted row', async () => {
    const expires = new Date('2026-05-01T00:00:00.000Z')
    sqlOneMock.mockResolvedValue({
      session_token: 'oldtok',
      user_id: 'u3',
      expires,
    })

    const adapter = PgAdapter()
    const session = await adapter.deleteSession!('oldtok')

    const [text, params] = sqlOneMock.mock.calls[0] as [string, unknown[]]
    expect(text).toMatch(/DELETE FROM sessions/)
    expect(text).toMatch(/RETURNING/)
    expect(params).toEqual(['oldtok'])
    expect(session).toEqual({ sessionToken: 'oldtok', userId: 'u3', expires })
  })
})

describe('getUser / deleteUser not-found and delete behaviour', () => {
  it('getUser returns null (not undefined) when absent', async () => {
    sqlOneMock.mockResolvedValue(null)
    const adapter = PgAdapter()
    const result = await adapter.getUser!('missing')
    expect(result).toBeNull()
  })

  it('deleteUser issues a DELETE against users by id', async () => {
    sqlMock.mockResolvedValue([])
    const adapter = PgAdapter()
    await adapter.deleteUser!('u1')

    const [text, params] = sqlMock.mock.calls[0] as [string, unknown[]]
    expect(text).toMatch(/DELETE FROM users WHERE id = \$1/)
    expect(params).toEqual(['u1'])
  })
})

describe('linkAccount / unlinkAccount', () => {
  it('linkAccount inserts snake_case OAuth token columns from camelCase/snake_case AdapterAccount fields', async () => {
    sqlMock.mockResolvedValue([])
    const adapter = PgAdapter()

    await adapter.linkAccount!({
      userId: 'u1',
      type: 'oauth',
      provider: 'google',
      providerAccountId: 'google-123',
      refresh_token: 'r',
      access_token: 'a',
      expires_at: 1234,
      token_type: 'bearer',
      scope: 'openid email profile',
      id_token: 'idt',
      session_state: null,
    } as never)

    const [text, params] = sqlMock.mock.calls[0] as [string, unknown[]]
    expect(text).toMatch(/INSERT INTO accounts/)
    expect(params).toEqual([
      'u1',
      'oauth',
      'google',
      'google-123',
      'r',
      'a',
      1234,
      'bearer',
      'openid email profile',
      'idt',
      null,
    ])
  })

  it('unlinkAccount deletes by provider + provider_account_id', async () => {
    sqlMock.mockResolvedValue([])
    const adapter = PgAdapter()

    await adapter.unlinkAccount!({
      provider: 'google',
      providerAccountId: 'google-123',
    })

    const [text, params] = sqlMock.mock.calls[0] as [string, unknown[]]
    expect(text).toMatch(/DELETE FROM accounts/)
    expect(params).toEqual(['google', 'google-123'])
  })
})
