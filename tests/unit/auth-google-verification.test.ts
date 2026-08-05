/**
 * The Google identity gate that runs before the allowlist.
 *
 * The allowlist decides WHICH address may sign in. This gate decides whether the
 * address presented is one Google actually verified, and whether it is the same
 * address the session would be created for. Both questions have to be answered
 * before `isAuthorised()` is consulted, for two reasons:
 *
 *   1. An unverified Google address proves nothing about who controls it. An
 *      account can assert an `email` it never confirmed, so whoever can create
 *      such an account can present an operator's address.
 *   2. The profile Google returns and the user record NextAuth is about to
 *      persist are two different objects. If they are allowed to disagree, a
 *      verified stranger's profile can carry an operator's user record through
 *      the gate.
 *
 * These tests state the contract rather than the implementation: exactly one
 * shape is admitted — provider `google`, `email_verified === true` (the boolean,
 * not something merely truthy), and profile/user addresses that agree once
 * normalised. Every other shape is refused, and a refusal must issue no database
 * query at all, since a query is the first observable step towards a persisted
 * user, account, or session row.
 *
 * No database is used: '../../src/lib/db' is mocked throughout.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, NextAuthOptions, Profile, User } from 'next-auth'

const { sqlMock } = vi.hoisted(() => ({ sqlMock: vi.fn() }))

vi.mock('../../src/lib/db', () => ({
  sql: sqlMock,
  sqlOne: vi.fn(),
}))

import { authOptions, isVerifiedGoogleIdentity } from '../../src/lib/auth'

const OPERATOR = 'mike@onlinebusiness.com'
const STRANGER = 'attacker@example.com'

type SignInCallback = NonNullable<
  NonNullable<NextAuthOptions['callbacks']>['signIn']
>
type SignInParams = Parameters<SignInCallback>[0]

/**
 * A Google profile carrying whatever fields a test needs to simulate.
 *
 * The assertion is the point: `email_verified` is absent from next-auth's
 * `Profile` type, which is exactly why the production code has to validate it
 * at runtime instead of reading it as though it were typed.
 */
function googleProfile(fields: Record<string, unknown>): Profile {
  return { sub: 'google-subject-1', ...fields } as Profile
}

function verifiedProfile(email = OPERATOR): Profile {
  return googleProfile({ email, email_verified: true })
}

function googleAccount(): Account {
  return {
    provider: 'google',
    type: 'oauth',
    providerAccountId: 'google-subject-1',
  }
}

function userWith(email: string | null | undefined): User {
  return { id: 'user-1', name: 'Operator', email, image: null }
}

function params(overrides: Partial<SignInParams> = {}): SignInParams {
  return {
    user: userWith(OPERATOR),
    account: googleAccount(),
    profile: verifiedProfile(),
    ...overrides,
  }
}

/** Calls the wired signIn callback exactly as next-auth would. */
async function signIn(
  overrides: Partial<SignInParams> = {},
): Promise<string | boolean> {
  const callback = authOptions().callbacks?.signIn
  if (!callback) throw new Error('no signIn callback is configured')
  return callback(params(overrides))
}

/** A database that would admit the operator, if it were ever asked. */
function permissiveDatabase() {
  return async (text: string) =>
    /SELECT role/.test(text) ? [{ role: 'operator' }] : [{ n: '1' }]
}

const originalEnv = { ...process.env }

beforeEach(() => {
  sqlMock.mockReset()
  process.env.ADMIN_ALLOWED_EMAILS = OPERATOR
  process.env.AUTH_SECRET = 'test-secret'
  process.env.AUTH_GOOGLE_ID = 'test-google-id'
  process.env.AUTH_GOOGLE_SECRET = 'test-google-secret'
})

afterEach(() => {
  vi.restoreAllMocks()
  process.env = { ...originalEnv }
})

describe('the one identity that is admitted', () => {
  it('accepts a verified Google profile whose address matches the user', () => {
    expect(isVerifiedGoogleIdentity(params())).toBe(true)
  })

  it('lets an admitted identity through to the allowlist and in', async () => {
    sqlMock.mockImplementation(permissiveDatabase())

    await expect(signIn()).resolves.toBe(true)
    expect(sqlMock).toHaveBeenCalled()
  })

  it('accepts addresses that agree after case and whitespace normalisation', () => {
    expect(
      isVerifiedGoogleIdentity(
        params({
          user: userWith('  MiKe@OnlineBusiness.COM '),
          profile: verifiedProfile('Mike@onlinebusiness.com'),
        }),
      ),
    ).toBe(true)
  })
})

describe('email_verified must be the boolean true', () => {
  it.each([
    ['false', false],
    ['the string "true"', 'true'],
    ['the string "TRUE"', 'TRUE'],
    ['the string "1"', '1'],
    ['the number 1', 1],
    ['null', null],
    ['undefined', undefined],
    ['an empty object', {}],
    ['an array', ['true']],
  ])('refuses %s', (_label, value) => {
    expect(
      isVerifiedGoogleIdentity(
        params({
          profile: googleProfile({ email: OPERATOR, email_verified: value }),
        }),
      ),
    ).toBe(false)
  })

  it('refuses a profile carrying no email_verified field at all', () => {
    expect(
      isVerifiedGoogleIdentity(
        params({ profile: googleProfile({ email: OPERATOR }) }),
      ),
    ).toBe(false)
  })
})

describe('the profile itself must be a readable object', () => {
  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a string', 'email_verified=true'],
    ['a number', 1],
    ['a boolean', true],
    ['an array', [{ email: OPERATOR, email_verified: true }]],
  ])('refuses a profile that is %s', (_label, value) => {
    expect(isVerifiedGoogleIdentity(params({ profile: value as Profile }))).toBe(
      false,
    )
  })
})

describe('the profile address and the user address must agree', () => {
  it('refuses a verified stranger profile carrying an operator user record', () => {
    expect(
      isVerifiedGoogleIdentity(
        params({
          user: userWith(OPERATOR),
          profile: verifiedProfile(STRANGER),
        }),
      ),
    ).toBe(false)
  })

  it('refuses a verified operator profile carrying a stranger user record', () => {
    expect(
      isVerifiedGoogleIdentity(
        params({
          user: userWith(STRANGER),
          profile: verifiedProfile(OPERATOR),
        }),
      ),
    ).toBe(false)
  })

  it.each([
    ['missing', undefined],
    ['null', null],
    ['empty', ''],
    ['whitespace only', '   '],
    ['a number', 12345],
    ['an object', { address: OPERATOR }],
  ])('refuses a profile address that is %s', (_label, value) => {
    expect(
      isVerifiedGoogleIdentity(
        params({
          profile: googleProfile({ email: value, email_verified: true }),
        }),
      ),
    ).toBe(false)
  })

  it.each([
    ['missing', undefined],
    ['null', null],
    ['empty', ''],
    ['whitespace only', '   '],
  ])(
    'refuses a user address that is %s, even against a matching profile',
    (_label, value) => {
      expect(
        isVerifiedGoogleIdentity(
          params({
            user: userWith(value),
            profile: googleProfile({ email: value, email_verified: true }),
          }),
        ),
      ).toBe(false)
    },
  )
})

describe('the provider must be the one this application configured', () => {
  it('refuses a null account', () => {
    expect(isVerifiedGoogleIdentity(params({ account: null }))).toBe(false)
  })

  it.each([['credentials'], ['email'], ['github'], [''], ['Google']])(
    'refuses provider "%s"',
    (provider) => {
      expect(
        isVerifiedGoogleIdentity(
          params({ account: { ...googleAccount(), provider } }),
        ),
      ).toBe(false)
    },
  )
})

/** Every refusal shape, expressed as the callback would receive it. */
const REFUSALS: Array<[string, Partial<SignInParams>]> = [
  [
    'an unverified address',
    { profile: googleProfile({ email: OPERATOR, email_verified: false }) },
  ],
  [
    'a truthy non-boolean email_verified',
    { profile: googleProfile({ email: OPERATOR, email_verified: 'true' }) },
  ],
  ['an absent email_verified', { profile: googleProfile({ email: OPERATOR }) }],
  ['an absent profile', { profile: undefined }],
  ['mismatched addresses', { profile: verifiedProfile(STRANGER) }],
  ['a null account', { account: null }],
  [
    'an unexpected provider',
    { account: { ...googleAccount(), provider: 'credentials' } },
  ],
  ['no user address', { user: userWith(null) }],
]

describe('a refusal leaves nothing behind', () => {
  it.each(REFUSALS)(
    'refuses %s without issuing a single database query',
    async (_label, overrides) => {
      sqlMock.mockImplementation(permissiveDatabase())

      await expect(signIn(overrides)).resolves.toBe(false)
      expect(sqlMock).not.toHaveBeenCalled()
    },
  )

  it('refuses with exactly false, never a redirect a browser would follow', async () => {
    sqlMock.mockImplementation(permissiveDatabase())

    for (const [, overrides] of REFUSALS) {
      const result = await signIn(overrides)

      expect(result).toBe(false)
      expect(typeof result).toBe('boolean')
    }
  })
})

describe('verification is additional to the allowlist, never a substitute', () => {
  it('still refuses a verified identity that the database allowlist does not admit', async () => {
    sqlMock.mockImplementation(async (text: string) =>
      /SELECT role/.test(text) ? [] : [{ n: '3' }],
    )

    await expect(signIn()).resolves.toBe(false)
  })

  it('still refuses a verified identity when the bootstrap list is unset', async () => {
    delete process.env.ADMIN_ALLOWED_EMAILS
    sqlMock.mockImplementation(permissiveDatabase())

    await expect(signIn()).resolves.toBe(false)
    expect(sqlMock).not.toHaveBeenCalled()
  })

  it('still refuses a verified identity absent from the bootstrap list', async () => {
    sqlMock.mockImplementation(permissiveDatabase())

    await expect(
      signIn({ user: userWith(STRANGER), profile: verifiedProfile(STRANGER) }),
    ).resolves.toBe(false)
    expect(sqlMock).not.toHaveBeenCalled()
  })

  it('still refuses a verified identity when the database cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    sqlMock.mockRejectedValue(new Error('connection terminated'))

    await expect(signIn()).resolves.toBe(false)
  })
})
