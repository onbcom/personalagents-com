/**
 * The two server actions that generate and approve a VoiceGenie knowledge
 * release for "Persia" (src/app/admin/voice/actions.ts).
 *
 * Same rationale as tests/unit/admin-publish-actions.test.ts: a server action
 * is a POST endpoint the rendering page does not protect, so what matters is
 * the endpoint's behaviour when the form is bypassed — authorisation before
 * anything else, input parsed rather than trusted, and a refusal that never
 * reaches the underlying database function.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  requireOperator: vi.fn(),
  requirePublisher: vi.fn(),
  generateVoiceKnowledgeRelease: vi.fn(),
  approveVoiceKnowledgeRelease: vi.fn(),
  revalidatePath: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))

vi.mock('@/lib/session', async () => {
  const actual = await vi.importActual<typeof import('../../src/lib/session')>('../../src/lib/session')
  return { ...actual, requireOperator: mocks.requireOperator, requirePublisher: mocks.requirePublisher }
})

vi.mock('@/lib/voice/knowledge', () => ({
  generateVoiceKnowledgeRelease: mocks.generateVoiceKnowledgeRelease,
  approveVoiceKnowledgeRelease: mocks.approveVoiceKnowledgeRelease,
  VoiceKnowledgeError: class VoiceKnowledgeError extends Error {
    constructor(
      message: string,
      readonly code: string,
      readonly detail?: unknown,
    ) {
      super(message)
      this.name = 'VoiceKnowledgeError'
    }
  },
}))

import { NotAuthorisedError } from '../../src/lib/session'
import {
  approveVoiceKnowledgeReleaseAction,
  generateVoiceKnowledgeReleaseAction,
} from '../../src/app/admin/voice/actions'

const RELEASE_ID = '33333333-3333-4333-8333-333333333333'
const CONTENT_SHA = 'b'.repeat(64)

const OPERATOR = { id: '99999999-9999-4999-8999-999999999999', email: 'reviewer@example.com', role: 'reviewer' as const }
const PUBLISHER = { id: '88888888-8888-4888-8888-888888888888', email: 'publisher@example.com', role: 'operator' as const }

const IDLE = { ok: false, message: '' }

function form(fields: Record<string, string>): FormData {
  const data = new FormData()
  for (const [key, value] of Object.entries(fields)) data.set(key, value)
  return data
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.requireOperator.mockResolvedValue(OPERATOR)
  mocks.requirePublisher.mockResolvedValue(PUBLISHER)
  mocks.generateVoiceKnowledgeRelease.mockResolvedValue({
    releaseId: RELEASE_ID,
    version: 3,
    release: { facts: [{}, {}] },
    contentSha256: CONTENT_SHA,
    reused: false,
  })
  mocks.approveVoiceKnowledgeRelease.mockResolvedValue({
    releaseId: RELEASE_ID,
    version: 3,
    supersededReleaseId: null,
  })
})

describe('generateVoiceKnowledgeReleaseAction', () => {
  it('requires an operator and does no work when unauthorised', async () => {
    mocks.requireOperator.mockRejectedValue(new NotAuthorisedError())

    const result = await generateVoiceKnowledgeReleaseAction(IDLE, form({}))

    expect(result.ok).toBe(false)
    expect(mocks.generateVoiceKnowledgeRelease).not.toHaveBeenCalled()
  })

  it('checks authorisation before doing anything else', async () => {
    const order: string[] = []
    mocks.requireOperator.mockImplementation(async () => {
      order.push('auth')
      throw new NotAuthorisedError()
    })
    mocks.generateVoiceKnowledgeRelease.mockImplementation(async () => {
      order.push('generate')
      return {}
    })

    await generateVoiceKnowledgeReleaseAction(IDLE, form({}))

    expect(order).toEqual(['auth'])
  })

  it('builds a draft and reports the fact count, without implying it is approved', async () => {
    const result = await generateVoiceKnowledgeReleaseAction(IDLE, form({}))

    expect(mocks.generateVoiceKnowledgeRelease).toHaveBeenCalledWith({ actorId: OPERATOR.id })
    expect(result.ok).toBe(true)
    expect(result.message).toMatch(/2 fact/)
    // "Nothing is approved" is an honest negation, not a claim of approval.
    expect(result.message).toMatch(/nothing is approved/i)
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/admin/voice/')
  })

  it('reports plainly when regeneration produced no new draft', async () => {
    mocks.generateVoiceKnowledgeRelease.mockResolvedValue({
      releaseId: RELEASE_ID,
      version: 3,
      release: { facts: [] },
      contentSha256: CONTENT_SHA,
      reused: true,
    })

    const result = await generateVoiceKnowledgeReleaseAction(IDLE, form({}))

    expect(result.ok).toBe(true)
    expect(result.message).toMatch(/nothing changed/i)
  })

  it('surfaces the reason a draft could not be built', async () => {
    mocks.generateVoiceKnowledgeRelease.mockRejectedValue(
      Object.assign(new Error('There are no publishable claims right now.'), { code: 'no_evidence' }),
    )

    const result = await generateVoiceKnowledgeReleaseAction(IDLE, form({}))

    expect(result).toEqual({ ok: false, message: 'There are no publishable claims right now.' })
  })
})

describe('approveVoiceKnowledgeReleaseAction', () => {
  it('requires the publisher role and does no work when a reviewer calls it', async () => {
    mocks.requirePublisher.mockRejectedValue(
      new NotAuthorisedError('This action requires the operator role.'),
    )

    const result = await approveVoiceKnowledgeReleaseAction(
      IDLE,
      form({ releaseId: RELEASE_ID, expectedContentSha256: CONTENT_SHA }),
    )

    expect(result.ok).toBe(false)
    expect(mocks.approveVoiceKnowledgeRelease).not.toHaveBeenCalled()
  })

  it('checks authorisation before reading the form', async () => {
    const order: string[] = []
    mocks.requirePublisher.mockImplementation(async () => {
      order.push('auth')
      throw new NotAuthorisedError()
    })

    await approveVoiceKnowledgeReleaseAction(
      IDLE,
      form({ releaseId: RELEASE_ID, expectedContentSha256: CONTENT_SHA }),
    )

    expect(order).toEqual(['auth'])
  })

  it('approves with the exact digest and note posted', async () => {
    const result = await approveVoiceKnowledgeReleaseAction(
      IDLE,
      form({ releaseId: RELEASE_ID, expectedContentSha256: CONTENT_SHA, note: 'Checked every fact.' }),
    )

    expect(mocks.approveVoiceKnowledgeRelease).toHaveBeenCalledWith({
      releaseId: RELEASE_ID,
      approverId: PUBLISHER.id,
      expectedContentSha256: CONTENT_SHA,
      note: 'Checked every fact.',
    })
    expect(result.ok).toBe(true)
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/admin/voice/')
    expect(mocks.revalidatePath).toHaveBeenCalledWith(`/admin/voice/${RELEASE_ID}/`)
  })

  it.each([
    ['a malformed release id', { releaseId: 'nope', expectedContentSha256: CONTENT_SHA }],
    ['no release id', { expectedContentSha256: CONTENT_SHA }],
    ['a malformed digest', { releaseId: RELEASE_ID, expectedContentSha256: 'not-hex' }],
    ['no digest at all', { releaseId: RELEASE_ID }],
  ])('leaves the release alone given %s', async (_label, fields) => {
    const result = await approveVoiceKnowledgeReleaseAction(IDLE, form(fields as Record<string, string>))

    expect(result.ok).toBe(false)
    expect(mocks.approveVoiceKnowledgeRelease).not.toHaveBeenCalled()
  })

  it('reports drift refusal in words the operator can act on', async () => {
    mocks.approveVoiceKnowledgeRelease.mockRejectedValue(
      Object.assign(new Error('The evidence or rubric behind this release changed since it was built.'), {
        code: 'drifted',
      }),
    )

    const result = await approveVoiceKnowledgeReleaseAction(
      IDLE,
      form({ releaseId: RELEASE_ID, expectedContentSha256: CONTENT_SHA }),
    )

    expect(result.ok).toBe(false)
    expect(result.message).toMatch(/changed since it was built/)
  })

  it('says approval did not upload anything, never that it did', async () => {
    const result = await approveVoiceKnowledgeReleaseAction(
      IDLE,
      form({ releaseId: RELEASE_ID, expectedContentSha256: CONTENT_SHA }),
    )

    expect(result.message).toMatch(/nothing was uploaded automatically/i)
  })
})
