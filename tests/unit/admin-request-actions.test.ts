/**
 * The owner-alert retry action (src/app/admin/requests/actions.ts).
 *
 * Same rationale as tests/unit/voice-consultation-actions.test.ts: a server
 * action is a POST endpoint, and the page that renders its button is not what
 * protects it. This one names a record holding a visitor's email address, the
 * consent under which it was given, and free text they wrote, and it can cause
 * an email to be sent — so the thing worth asserting is the ORDER: authorise
 * first, and reach neither the form nor the service on a refusal.
 *
 * The alerting service is mocked. What it does is covered exhaustively in
 * tests/unit/consultation-requests.test.ts; what matters here is that this
 * action reports each of its outcomes as what it actually was, and never dresses
 * a message nobody received as one that was sent.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  requireOperator: vi.fn(),
  notifyOwnerOfAssistanceRequest: vi.fn(),
  revalidatePath: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))

vi.mock('@/lib/session', async () => {
  const actual =
    await vi.importActual<typeof import('../../src/lib/session')>('../../src/lib/session')
  return { ...actual, requireOperator: mocks.requireOperator }
})

vi.mock('@/lib/consultations/requests', () => ({
  MAX_OWNER_ALERT_ATTEMPTS: 5,
  notifyOwnerOfAssistanceRequest: mocks.notifyOwnerOfAssistanceRequest,
}))

import { NotAuthorisedError } from '../../src/lib/session'
import { retryOwnerAlertAction } from '../../src/app/admin/requests/actions'

const OPERATOR = {
  id: '99999999-9999-4999-8999-999999999999',
  email: 'operator@example.com',
  role: 'operator' as const,
}

const REQUEST_ID = '22222222-2222-4222-8222-222222222222'

const INITIAL = { ok: false, message: '' }

function form(requestId?: string): FormData {
  const data = new FormData()
  if (requestId !== undefined) data.set('requestId', requestId)
  return data
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.requireOperator.mockResolvedValue(OPERATOR)
  mocks.notifyOwnerOfAssistanceRequest.mockResolvedValue({ ok: true, code: 'sent' })
})

// ---------------------------------------------------------------------------
// Authorisation, before anything else
// ---------------------------------------------------------------------------

describe('retryOwnerAlertAction — authorisation', () => {
  it('refuses an unauthenticated caller without sending anything', async () => {
    mocks.requireOperator.mockRejectedValue(new NotAuthorisedError())

    const result = await retryOwnerAlertAction(INITIAL, form(REQUEST_ID))

    expect(result.ok).toBe(false)
    expect(result.message).toBe('Not authorised.')
    expect(mocks.notifyOwnerOfAssistanceRequest).not.toHaveBeenCalled()
  })

  it('authorises before it reads the form, not after', async () => {
    const order: string[] = []
    mocks.requireOperator.mockImplementation(async () => {
      order.push('authorise')
      throw new NotAuthorisedError()
    })

    // A FormData whose reads are observable: if any field is touched before the
    // authorisation check, the ordering this action depends on is broken.
    const data = form(REQUEST_ID)
    const observed = new Proxy(data, {
      get(target, property, receiver) {
        if (property === 'get') {
          return (name: string) => {
            order.push('read-form')
            return target.get(name)
          }
        }
        return Reflect.get(target, property, receiver)
      },
    })

    await retryOwnerAlertAction(INITIAL, observed)

    expect(order).toEqual(['authorise'])
  })

  it('refuses a request that names nothing, without reaching the service', async () => {
    const result = await retryOwnerAlertAction(INITIAL, form('   '))

    expect(result.ok).toBe(false)
    expect(mocks.notifyOwnerOfAssistanceRequest).not.toHaveBeenCalled()
  })

  it('refuses a value that is not an id, rather than handing it to the service', async () => {
    // FormData is untrusted input in exactly the way a JSON body is, and this
    // file's house rule is that it is parsed with Zod before it travels. The
    // service does validate, but a caller that leans on the callee to do it has
    // no rule left the moment a second caller appears.
    for (const malformed of ['not-a-uuid', `${REQUEST_ID} OR 1=1`, `${REQUEST_ID}x`]) {
      const result = await retryOwnerAlertAction(INITIAL, form(malformed))

      expect(result.ok).toBe(false)
      expect(mocks.notifyOwnerOfAssistanceRequest).not.toHaveBeenCalled()
    }
  })
})

// ---------------------------------------------------------------------------
// Reporting the outcome honestly
// ---------------------------------------------------------------------------

describe('retryOwnerAlertAction — outcomes', () => {
  it('reports a genuine send as a success', async () => {
    const result = await retryOwnerAlertAction(INITIAL, form(REQUEST_ID))

    expect(mocks.notifyOwnerOfAssistanceRequest).toHaveBeenCalledWith(REQUEST_ID)
    expect(result.ok).toBe(true)
    expect(result.tone).toBe('success')
  })

  it('does not dress an already-sent alert as a message this click sent', async () => {
    mocks.notifyOwnerOfAssistanceRequest.mockResolvedValue({ ok: true, code: 'already_sent' })

    const result = await retryOwnerAlertAction(INITIAL, form(REQUEST_ID))

    expect(result.tone).toBe('warning')
    expect(result.message).toContain('already')
  })

  it('says plainly that nobody was notified when the provider refused', async () => {
    mocks.notifyOwnerOfAssistanceRequest.mockResolvedValue({
      ok: false,
      code: 'provider_failed',
    })

    const result = await retryOwnerAlertAction(INITIAL, form(REQUEST_ID))

    expect(result.ok).toBe(false)
    expect(result.message).toContain('nobody was notified')
  })

  it('stands down visibly rather than silently when another attempt is in flight', async () => {
    mocks.notifyOwnerOfAssistanceRequest.mockResolvedValue({ ok: false, code: 'in_flight' })

    const result = await retryOwnerAlertAction(INITIAL, form(REQUEST_ID))

    expect(result.ok).toBe(false)
    expect(result.message).toContain('in flight')
  })

  it('names the bound when the attempts are gone, and points at the visitor', async () => {
    mocks.notifyOwnerOfAssistanceRequest.mockResolvedValue({
      ok: false,
      code: 'attempts_exhausted',
    })

    const result = await retryOwnerAlertAction(INITIAL, form(REQUEST_ID))

    expect(result.message).toContain('5')
    expect(result.message).toContain('Contact the visitor directly')
  })

  it('leaks no provider or database detail on an internal failure', async () => {
    mocks.notifyOwnerOfAssistanceRequest.mockResolvedValue({ ok: false, code: 'error' })

    const result = await retryOwnerAlertAction(INITIAL, form(REQUEST_ID))

    expect(result.ok).toBe(false)
    expect(result.message).toBe(
      'The alert could not be attempted. The failure is in the server log.',
    )
  })

  it('refreshes both the queue and the request after an attempt', async () => {
    await retryOwnerAlertAction(INITIAL, form(REQUEST_ID))

    expect(mocks.revalidatePath).toHaveBeenCalledWith('/admin/requests/')
    expect(mocks.revalidatePath).toHaveBeenCalledWith(`/admin/requests/${REQUEST_ID}/`)
  })
})
