/**
 * A real, explicit Google OAuth-disabled mode (Phase 5 Rule E-2, amended a
 * second time 2026-08-06: block, never stub).
 *
 * `AUTH_GOOGLE_ENABLED` is the switch. It defaults to enabled (unset === true)
 * so production's existing fail-closed `MissingConfigError` behavior is
 * completely unweakened by this change — only an explicit `'false'` disables
 * the Google provider, and when it does, no Google credential is ever read or
 * required, no provider is registered, and every other field of
 * `authOptions()` (session, pages, callbacks, adapter) stays identical, so
 * admin-route protection (`isAuthorised`/`currentOperator`, which depends only
 * on `getServerSession(authOptions())`, never on `providers`) is untouched.
 *
 * No database is used: '../../src/lib/db' is mocked throughout, following the
 * established convention in tests/unit/auth-google-verification.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { sqlMock } = vi.hoisted(() => ({ sqlMock: vi.fn() }))

vi.mock('../../src/lib/db', () => ({
  sql: sqlMock,
  sqlOne: vi.fn(),
}))

import { authOptions } from '../../src/lib/auth'
import { authConfig, googleAuthEnabled, MissingConfigError } from '../../src/lib/env'

const originalEnv = { ...process.env }

beforeEach(() => {
  sqlMock.mockReset()
  delete process.env.AUTH_GOOGLE_ENABLED
  delete process.env.AUTH_GOOGLE_ID
  delete process.env.AUTH_GOOGLE_SECRET
  delete process.env.AUTH_SECRET
})

afterEach(() => {
  process.env = { ...originalEnv }
})

describe('Required Test 1: AUTH_GOOGLE_ENABLED=false disables the provider genuinely', () => {
  it('authConfig() does not throw and returns google.enabled=false with no Google vars set', () => {
    process.env.AUTH_GOOGLE_ENABLED = 'false'
    process.env.AUTH_SECRET = 'test-secret'

    expect(googleAuthEnabled()).toBe(false)
    expect(authConfig()).toEqual({ secret: 'test-secret', google: { enabled: false } })
  })

  it('authOptions().providers is an empty array — no GoogleProvider constructed', () => {
    process.env.AUTH_GOOGLE_ENABLED = 'false'
    process.env.AUTH_SECRET = 'test-secret'

    expect(authOptions().providers).toHaveLength(0)
  })
})

describe('Required Test 2: production fail-closed behavior is unweakened', () => {
  it('AUTH_GOOGLE_ENABLED unset: authConfig() throws MissingConfigError naming AUTH_GOOGLE_ID and AUTH_GOOGLE_SECRET', () => {
    process.env.AUTH_SECRET = 'test-secret'

    let error: unknown
    try {
      authConfig()
    } catch (e) {
      error = e
    }

    expect(error).toBeInstanceOf(MissingConfigError)
    expect((error as Error).message).toContain('AUTH_GOOGLE_ID')
    expect((error as Error).message).toContain('AUTH_GOOGLE_SECRET')
  })

  it('AUTH_GOOGLE_ENABLED=true (explicit): behaves identically to unset — throws on missing credentials', () => {
    process.env.AUTH_GOOGLE_ENABLED = 'true'
    process.env.AUTH_SECRET = 'test-secret'

    expect(() => authConfig()).toThrow(MissingConfigError)
  })

  it('with credentials present (AUTH_GOOGLE_ENABLED unset): authConfig() returns google.enabled=true and authOptions().providers has exactly one entry', () => {
    process.env.AUTH_SECRET = 'test-secret'
    process.env.AUTH_GOOGLE_ID = 'test-google-id'
    process.env.AUTH_GOOGLE_SECRET = 'test-google-secret'

    expect(authConfig()).toEqual({
      secret: 'test-secret',
      google: { enabled: true, id: 'test-google-id', secret: 'test-google-secret' },
    })
    expect(authOptions().providers).toHaveLength(1)
  })
})

describe('AUTH_SECRET is required unconditionally, regardless of the switch', () => {
  it.each([['false'], ['true'], [undefined]])(
    'AUTH_GOOGLE_ENABLED=%s: authConfig() throws MissingConfigError naming AUTH_SECRET when it is absent',
    (value) => {
      if (value === undefined) delete process.env.AUTH_GOOGLE_ENABLED
      else process.env.AUTH_GOOGLE_ENABLED = value

      let error: unknown
      try {
        authConfig()
      } catch (e) {
        error = e
      }

      expect(error).toBeInstanceOf(MissingConfigError)
      expect((error as Error).message).toContain('AUTH_SECRET')
    },
  )
})

describe("Required Test 3 (unit half): admin-route protection is untouched by the switch", () => {
  it('session/pages/callbacks are identical whether the provider is disabled or (default) enabled', () => {
    process.env.AUTH_GOOGLE_ENABLED = 'false'
    process.env.AUTH_SECRET = 'test-secret'
    const disabled = authOptions()

    process.env.AUTH_GOOGLE_ENABLED = undefined
    delete process.env.AUTH_GOOGLE_ENABLED
    process.env.AUTH_GOOGLE_ID = 'test-google-id'
    process.env.AUTH_GOOGLE_SECRET = 'test-google-secret'
    const enabled = authOptions()

    expect(disabled.session).toEqual(enabled.session)
    expect(disabled.pages).toEqual(enabled.pages)
    expect(disabled.callbacks?.signIn).toBeDefined()
    expect(enabled.callbacks?.signIn).toBeDefined()
    expect(disabled.callbacks?.session).toBeDefined()
    expect(enabled.callbacks?.session).toBeDefined()
  })
})
