/**
 * The server action that closes a claim conflict.
 *
 * The safety properties of the decision itself — row locking, drift refusal,
 * "does not approve, does not publish, does not delete" — live in
 * ../../src/lib/evidence/publication.ts and are asserted in publication.test.ts.
 * They are deliberately not restated here.
 *
 * What this file asserts is the boundary that function sits behind, given that
 * a server action is a POST endpoint and the form that renders it protects
 * nothing:
 *
 *   1. authorisation happens before anything else
 *   2. input is parsed, not trusted — including the state token
 *   3. a refusal is inert: resolveConflict is never entered, so nothing moved
 *   4. success closes a conflict and nothing more — no revision is built,
 *      published, or rolled back, and no public surface is revalidated
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  requireOperator: vi.fn(),
  requirePublisher: vi.fn(),
  resolveConflict: vi.fn(),
  detectConflicts: vi.fn(),
  createProfileRevision: vi.fn(),
  publishProfileRevision: vi.fn(),
  rollbackProfile: vi.fn(),
  reviewClaim: vi.fn(),
  setPlatformStatus: vi.fn(),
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

vi.mock('@/lib/evidence/publication', () => ({
  resolveConflict: mocks.resolveConflict,
  detectConflicts: mocks.detectConflicts,
  ConflictError: class ConflictError extends Error {
    constructor(
      message: string,
      readonly code: string,
    ) {
      super(message)
      this.name = 'ConflictError'
    }
  },
}))

vi.mock('@/lib/profile/revisions', () => ({
  createProfileRevision: mocks.createProfileRevision,
  publishProfileRevision: mocks.publishProfileRevision,
  rollbackProfile: mocks.rollbackProfile,
}))

vi.mock('@/lib/evidence/review', () => ({
  acceptJobResult: vi.fn(),
  rejectJobResult: vi.fn(),
  reviewClaim: mocks.reviewClaim,
  setPlatformStatus: mocks.setPlatformStatus,
  withdrawClaim: vi.fn(),
}))

vi.mock('@/lib/model-runtime/queue', () => ({ submitJobResult: vi.fn() }))

vi.mock('@/lib/profile/publish-review', async () => {
  const actual = await vi.importActual<
    typeof import('../../src/lib/profile/publish-review')
  >('../../src/lib/profile/publish-review')
  return {
    ...actual,
    publishConfirmationTarget: vi.fn(),
    platformSlugById: vi.fn(),
  }
})

import { NotAuthorisedError } from '../../src/lib/session'
import { resolveConflictAction } from '../../src/app/admin/actions'

const CONFLICT_ID = '55555555-5555-4555-8555-555555555555'
const CLAIM_A_ID = '11111111-1111-4111-8111-111111111111'
const TOKEN = 'a'.repeat(64)
const REASON = 'The vendor pricing page is authoritative over the review site.'

const REVIEWER = {
  id: '99999999-9999-4999-8999-999999999999',
  email: 'reviewer@example.com',
  role: 'reviewer' as const,
}

const IDLE = { ok: false, message: '' }

function form(fields: Record<string, string>): FormData {
  const data = new FormData()
  for (const [key, value] of Object.entries(fields)) data.set(key, value)
  return data
}

const VALID = {
  conflictId: CONFLICT_ID,
  choice: 'withdraw_b',
  reason: REASON,
  stateToken: TOKEN,
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.requireOperator.mockResolvedValue(REVIEWER)
  mocks.resolveConflict.mockResolvedValue({ withdrawnClaimId: CLAIM_A_ID })
})

describe('authorisation comes first', () => {
  it('refuses an unauthenticated caller and decides nothing', async () => {
    mocks.requireOperator.mockRejectedValue(new NotAuthorisedError())

    const result = await resolveConflictAction(IDLE, form(VALID))

    expect(result.ok).toBe(false)
    expect(mocks.resolveConflict).not.toHaveBeenCalled()
  })

  it('checks authorisation before reading the form', async () => {
    const order: string[] = []
    mocks.requireOperator.mockImplementation(async () => {
      order.push('auth')
      throw new NotAuthorisedError()
    })
    mocks.resolveConflict.mockImplementation(async () => {
      order.push('resolve')
      return { withdrawnClaimId: null }
    })

    await resolveConflictAction(IDLE, form(VALID))

    expect(order).toEqual(['auth'])
  })

  it('attributes the decision to the signed-in operator, never to the form', async () => {
    await resolveConflictAction(
      IDLE,
      form({ ...VALID, resolvedBy: 'someone-else', actorId: 'someone-else' }),
    )

    expect(mocks.resolveConflict).toHaveBeenCalledWith(
      expect.objectContaining({ resolvedBy: REVIEWER.id }),
    )
  })
})

describe('input is parsed, not trusted', () => {
  it.each([
    ['a malformed conflict id', { ...VALID, conflictId: 'nope' }],
    ['no conflict id at all', { choice: 'withdraw_b', reason: REASON, stateToken: TOKEN }],
    ['a choice outside the three the core accepts', { ...VALID, choice: 'withdraw_both' }],
    ['a choice naming a claim id instead of a side', { ...VALID, choice: CLAIM_A_ID }],
    ['no choice at all', { conflictId: CONFLICT_ID, reason: REASON, stateToken: TOKEN }],
    ['no reason', { conflictId: CONFLICT_ID, choice: 'withdraw_b', stateToken: TOKEN }],
    ['a reason too short to be one', { ...VALID, reason: 'x' }],
    ['a blank reason', { ...VALID, reason: '   ' }],
    ['no state token', { conflictId: CONFLICT_ID, choice: 'withdraw_b', reason: REASON }],
    ['a state token that is not a digest', { ...VALID, stateToken: 'not-a-digest' }],
    ['a truncated state token', { ...VALID, stateToken: 'a'.repeat(63) }],
  ])('changes nothing given %s', async (_label, fields) => {
    const result = await resolveConflictAction(IDLE, form(fields as Record<string, string>))

    expect(result.ok).toBe(false)
    expect(result.message).not.toBe('')
    expect(mocks.resolveConflict).not.toHaveBeenCalled()
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('passes the token through byte for byte so the core can refuse a stale decision', async () => {
    await resolveConflictAction(IDLE, form(VALID))

    expect(mocks.resolveConflict).toHaveBeenCalledWith(
      expect.objectContaining({ expectedStateToken: TOKEN }),
    )
  })
})

describe('a refusal from the core is reported and inert', () => {
  it.each([
    [
      'stale',
      'This conflict changed after the page you decided from was loaded — a claim was withdrawn, re-reviewed, or edited. Nothing has been written. Reload the page and read the current evidence before deciding.',
      /Reload the page/,
    ],
    [
      'already_resolved',
      'Conflict is already resolved. Reload the page to see how it was decided.',
      /already resolved/i,
    ],
    ['not_found', 'Conflict not found.', /not found/i],
  ])('surfaces a %s refusal in words the operator can act on', async (code, message, matcher) => {
    mocks.resolveConflict.mockRejectedValue(Object.assign(new Error(message), { code }))

    const result = await resolveConflictAction(IDLE, form(VALID))

    expect(result.ok).toBe(false)
    expect(result.message).toMatch(matcher)
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
})

describe('a resolution closes a conflict and nothing more', () => {
  it('hands the decision to the core exactly as the operator gave it', async () => {
    const result = await resolveConflictAction(IDLE, form(VALID))

    expect(mocks.resolveConflict).toHaveBeenCalledWith({
      conflictId: CONFLICT_ID,
      resolvedBy: REVIEWER.id,
      resolution: REASON,
      choice: 'withdraw_b',
      expectedStateToken: TOKEN,
    })
    expect(result.ok).toBe(true)
  })

  it('accepts keeping both sides', async () => {
    mocks.resolveConflict.mockResolvedValue({ withdrawnClaimId: null })

    const result = await resolveConflictAction(IDLE, form({ ...VALID, choice: 'keep_both' }))

    expect(result.ok).toBe(true)
    expect(mocks.resolveConflict).toHaveBeenCalledWith(
      expect.objectContaining({ choice: 'keep_both' }),
    )
  })

  it('approves nothing and publishes nothing', async () => {
    await resolveConflictAction(IDLE, form(VALID))

    expect(mocks.reviewClaim).not.toHaveBeenCalled()
    expect(mocks.setPlatformStatus).not.toHaveBeenCalled()
    expect(mocks.createProfileRevision).not.toHaveBeenCalled()
    expect(mocks.publishProfileRevision).not.toHaveBeenCalled()
    expect(mocks.rollbackProfile).not.toHaveBeenCalled()
  })

  it('says so in words that cannot be read as a publication', async () => {
    const result = await resolveConflictAction(IDLE, form(VALID))

    expect(result.message).not.toMatch(/\bpublished\b/i)
    expect(result.message).not.toMatch(/\bapproved\b/i)
    expect(result.message).not.toMatch(/\blive\b/i)
  })

  it('refreshes the admin surfaces and leaves the public ones alone', async () => {
    await resolveConflictAction(IDLE, form(VALID))

    const paths = mocks.revalidatePath.mock.calls.map(([path]) => path)
    expect(paths).toContain('/admin/conflicts/')
    expect(paths).toContain(`/admin/conflicts/${CONFLICT_ID}/`)
    // A published page serves a frozen revision document, so closing a conflict
    // changes nothing a visitor can see until a new revision is built and
    // approved. Revalidating a public path here would imply otherwise.
    for (const path of paths) {
      expect(path.startsWith('/admin/')).toBe(true)
    }
  })
})
