/**
 * The three server actions that put a profile live, take it live again, and
 * take it back.
 *
 * A server action is a POST endpoint. The page that renders its form is not what
 * protects it, and the form's `required` attributes are not what validates it —
 * so what is asserted here is the behaviour of the endpoint when the form is
 * bypassed entirely.
 *
 * The safety properties in ../../src/lib/profile/revisions.ts (digest
 * re-derivation, drift refusal, atomic pointer switch, audit records) are tested
 * in profile-revisions.test.ts and are deliberately not restated. What this file
 * asserts is the boundary those functions sit behind:
 *
 *   1. authorisation happens before anything else, on every action
 *   2. input is parsed, not trusted
 *   3. a refusal is inert — the publication function is never reached, so the
 *      active pointer cannot have moved
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  requireOperator: vi.fn(),
  requirePublisher: vi.fn(),
  createProfileRevision: vi.fn(),
  publishProfileRevision: vi.fn(),
  rollbackProfile: vi.fn(),
  publishConfirmationTarget: vi.fn(),
  platformSlugById: vi.fn(),
  revalidatePath: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))

vi.mock('@/lib/session', async () => {
  const actual = await vi.importActual<typeof import('../../src/lib/session')>(
    '../../src/lib/session',
  )
  return {
    ...actual,
    requireOperator: mocks.requireOperator,
    requirePublisher: mocks.requirePublisher,
  }
})

vi.mock('@/lib/profile/revisions', () => ({
  createProfileRevision: mocks.createProfileRevision,
  publishProfileRevision: mocks.publishProfileRevision,
  rollbackProfile: mocks.rollbackProfile,
  ProfileError: class ProfileError extends Error {
    constructor(
      message: string,
      readonly code: string,
      readonly detail?: unknown,
    ) {
      super(message)
      this.name = 'ProfileError'
    }
  },
}))

vi.mock('@/lib/evidence/review', () => ({
  acceptJobResult: vi.fn(),
  rejectJobResult: vi.fn(),
  reviewClaim: vi.fn(),
  setPlatformStatus: vi.fn(),
  withdrawClaim: vi.fn(),
}))

vi.mock('@/lib/model-runtime/queue', () => ({ submitJobResult: vi.fn() }))

import { NotAuthorisedError } from '../../src/lib/session'
import {
  createProfileRevisionAction,
  publishProfileRevisionAction,
  rollbackProfileAction,
} from '../../src/app/admin/actions'

// The real module is loaded for its pure confirmation rule; only the database
// read is replaced.
vi.mock('@/lib/profile/publish-review', async () => {
  const actual = await vi.importActual<
    typeof import('../../src/lib/profile/publish-review')
  >('../../src/lib/profile/publish-review')
  return {
    ...actual,
    publishConfirmationTarget: mocks.publishConfirmationTarget,
    platformSlugById: mocks.platformSlugById,
  }
})

const PLATFORM_ID = '11111111-1111-4111-8111-111111111111'
const REVISION_ID = '33333333-3333-4333-8333-333333333333'
const SLUG = 'example-agent'

const OPERATOR = {
  id: '99999999-9999-4999-8999-999999999999',
  email: 'operator@example.com',
  role: 'operator' as const,
}

const IDLE = { ok: false, message: '' }

function form(fields: Record<string, string>): FormData {
  const data = new FormData()
  for (const [key, value] of Object.entries(fields)) data.set(key, value)
  return data
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.requirePublisher.mockResolvedValue(OPERATOR)
  mocks.requireOperator.mockResolvedValue(OPERATOR)
  mocks.publishConfirmationTarget.mockResolvedValue({
    platformId: PLATFORM_ID,
    platformSlug: SLUG,
  })
  mocks.platformSlugById.mockResolvedValue(SLUG)
  mocks.createProfileRevision.mockResolvedValue({
    revisionId: REVISION_ID,
    claimSetSha256: 'b'.repeat(64),
    document: { claimIds: ['a', 'b', 'c'] },
  })
  mocks.publishProfileRevision.mockResolvedValue(undefined)
  mocks.rollbackProfile.mockResolvedValue({
    restoredRevisionId: '44444444-4444-4444-8444-444444444444',
    rolledBackRevisionId: REVISION_ID,
  })
})

describe('every publication action requires the operator role', () => {
  const cases = [
    {
      name: 'createProfileRevisionAction',
      run: () =>
        createProfileRevisionAction(IDLE, form({ platformId: PLATFORM_ID })),
      never: mocks.createProfileRevision,
    },
    {
      name: 'publishProfileRevisionAction',
      run: () =>
        publishProfileRevisionAction(
          IDLE,
          form({ revisionId: REVISION_ID, confirmation: SLUG }),
        ),
      never: mocks.publishProfileRevision,
    },
    {
      name: 'rollbackProfileAction',
      run: () =>
        rollbackProfileAction(
          IDLE,
          form({ platformId: PLATFORM_ID, reason: 'Wrong price published.' }),
        ),
      never: mocks.rollbackProfile,
    },
  ]

  for (const testCase of cases) {
    it(`${testCase.name} refuses a reviewer and does no work`, async () => {
      mocks.requirePublisher.mockRejectedValue(
        new NotAuthorisedError('This action requires the operator role.'),
      )

      const result = await testCase.run()

      expect(result.ok).toBe(false)
      expect(testCase.never).not.toHaveBeenCalled()
    })

    it(`${testCase.name} checks authorisation before reading the form`, async () => {
      const order: string[] = []
      mocks.requirePublisher.mockImplementation(async () => {
        order.push('auth')
        throw new NotAuthorisedError()
      })
      mocks.publishConfirmationTarget.mockImplementation(async () => {
        order.push('read')
        return { platformId: PLATFORM_ID, platformSlug: SLUG }
      })
      mocks.platformSlugById.mockImplementation(async () => {
        order.push('read')
        return SLUG
      })

      await testCase.run()

      // Nothing but the authorisation check may have run.
      expect(order).toEqual(['auth'])
    })
  }
})

describe('createProfileRevisionAction', () => {
  it('builds a draft for a valid platform id and says what it contains', async () => {
    const result = await createProfileRevisionAction(
      IDLE,
      form({ platformId: PLATFORM_ID }),
    )

    expect(mocks.createProfileRevision).toHaveBeenCalledWith({
      platformId: PLATFORM_ID,
      actorId: OPERATOR.id,
    })
    expect(result.ok).toBe(true)
    expect(result.message).toMatch(/3/)
    // A draft is not a publication, and the message must not suggest it is.
    expect(result.message).not.toMatch(/\bpublished\b/i)
  })

  it('refuses a platform id that is not a uuid', async () => {
    const result = await createProfileRevisionAction(
      IDLE,
      form({ platformId: 'not-a-uuid' }),
    )

    expect(result.ok).toBe(false)
    expect(mocks.createProfileRevision).not.toHaveBeenCalled()
  })

  it('surfaces the reason a draft could not be built', async () => {
    mocks.createProfileRevision.mockRejectedValue(
      Object.assign(new Error('Platform example-agent has no publishable claims.'), {
        code: 'no_evidence',
      }),
    )

    const result = await createProfileRevisionAction(
      IDLE,
      form({ platformId: PLATFORM_ID }),
    )

    expect(result).toEqual({
      ok: false,
      message: 'Platform example-agent has no publishable claims.',
    })
  })
})

describe('publishProfileRevisionAction', () => {
  it('publishes when the operator confirms with the platform slug', async () => {
    const result = await publishProfileRevisionAction(
      IDLE,
      form({
        revisionId: REVISION_ID,
        confirmation: SLUG,
        note: 'Checked every source.',
      }),
    )

    expect(mocks.publishProfileRevision).toHaveBeenCalledWith({
      revisionId: REVISION_ID,
      approverId: OPERATOR.id,
      note: 'Checked every source.',
    })
    expect(result.ok).toBe(true)
  })

  /**
   * The core of this file. Each of these is a request that reaches the endpoint
   * and must leave the site serving exactly what it served before — which, since
   * the pointer only moves inside publishProfileRevision, means that function is
   * never entered.
   */
  it.each([
    ['a missing confirmation', { revisionId: REVISION_ID }],
    ['an empty confirmation', { revisionId: REVISION_ID, confirmation: '   ' }],
    ['a wrong confirmation', { revisionId: REVISION_ID, confirmation: 'yes' }],
    [
      'a near-miss confirmation',
      { revisionId: REVISION_ID, confirmation: 'example-agents' },
    ],
    ['a malformed revision id', { revisionId: 'nope', confirmation: SLUG }],
    ['no revision id at all', { confirmation: SLUG }],
  ])('leaves the active pointer alone given %s', async (_label, fields) => {
    const result = await publishProfileRevisionAction(
      IDLE,
      form(fields as Record<string, string>),
    )

    expect(result.ok).toBe(false)
    expect(result.message).not.toBe('')
    expect(mocks.publishProfileRevision).not.toHaveBeenCalled()
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('refuses when the revision has no platform to confirm against', async () => {
    mocks.publishConfirmationTarget.mockResolvedValue(null)

    const result = await publishProfileRevisionAction(
      IDLE,
      form({ revisionId: REVISION_ID, confirmation: SLUG }),
    )

    expect(result.ok).toBe(false)
    expect(mocks.publishProfileRevision).not.toHaveBeenCalled()
  })

  it('reports drift refusal in the words the operator needs to act on', async () => {
    mocks.publishProfileRevision.mockRejectedValue(
      Object.assign(
        new Error(
          'The approved claim set changed after this revision was built. Rebuild it and review the diff before publishing.',
        ),
        { code: 'claim_set_changed' },
      ),
    )

    const result = await publishProfileRevisionAction(
      IDLE,
      form({ revisionId: REVISION_ID, confirmation: SLUG }),
    )

    expect(result.ok).toBe(false)
    expect(result.message).toMatch(/Rebuild it/)
  })

  it('revalidates the public profile once publication succeeded', async () => {
    await publishProfileRevisionAction(
      IDLE,
      form({ revisionId: REVISION_ID, confirmation: SLUG }),
    )

    const paths = mocks.revalidatePath.mock.calls.map(([path]) => path)
    expect(paths).toContain(`/agents/${SLUG}/`)
  })
})

describe('rollbackProfileAction', () => {
  it('returns the profile to its predecessor with the stated reason', async () => {
    const result = await rollbackProfileAction(
      IDLE,
      form({ platformId: PLATFORM_ID, reason: 'The price was wrong.' }),
    )

    expect(mocks.rollbackProfile).toHaveBeenCalledWith({
      platformId: PLATFORM_ID,
      actorId: OPERATOR.id,
      reason: 'The price was wrong.',
    })
    expect(result.ok).toBe(true)
  })

  it.each([
    ['no reason', { platformId: PLATFORM_ID }],
    ['a reason too short to be one', { platformId: PLATFORM_ID, reason: 'x' }],
    ['a malformed platform id', { platformId: 'nope', reason: 'The price was wrong.' }],
  ])('leaves the active pointer alone given %s', async (_label, fields) => {
    const result = await rollbackProfileAction(
      IDLE,
      form(fields as Record<string, string>),
    )

    expect(result.ok).toBe(false)
    expect(mocks.rollbackProfile).not.toHaveBeenCalled()
  })

  it('revalidates the restored profile so the reversal is visible immediately', async () => {
    await rollbackProfileAction(
      IDLE,
      form({ platformId: PLATFORM_ID, reason: 'The price was wrong.' }),
    )

    const paths = mocks.revalidatePath.mock.calls.map(([path]) => path)
    expect(paths).toContain(`/agents/${SLUG}/`)
  })

  it('still reports success when the slug for revalidation cannot be read', async () => {
    // The pointer has already moved; failing the operator's feedback over a
    // cache hint would misreport a reversal that did happen.
    mocks.platformSlugById.mockRejectedValue(new Error('database unreachable'))

    const result = await rollbackProfileAction(
      IDLE,
      form({ platformId: PLATFORM_ID, reason: 'The price was wrong.' }),
    )

    expect(result.ok).toBe(true)
  })

  it('explains when there is no predecessor to return to', async () => {
    mocks.rollbackProfile.mockRejectedValue(
      Object.assign(
        new Error(
          'This is the first published revision; there is no previous profile to return to. Withdraw the platform instead.',
        ),
        { code: 'no_predecessor' },
      ),
    )

    const result = await rollbackProfileAction(
      IDLE,
      form({ platformId: PLATFORM_ID, reason: 'The price was wrong.' }),
    )

    expect(result.ok).toBe(false)
    expect(result.message).toMatch(/Withdraw the platform instead/)
  })
})
