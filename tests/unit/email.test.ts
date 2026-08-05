/**
 * Emailit adapter tests.
 *
 * The database is mocked (same pattern as tests/unit/publication.test.ts) so
 * nothing here needs Postgres to be true. What matters: an already-recorded
 * dedupe key short-circuits before any network call; a 4xx response is never
 * retried; a 5xx/network failure is retried up to the bound and then
 * recorded as failed; a missing API key degrades to "recorded but not sent"
 * instead of throwing; and webhook signature verification is constant-time
 * and never throws on a malformed signature.
 */
import { createHmac } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { sqlMock, sqlOneMock } = vi.hoisted(() => ({
  sqlMock: vi.fn(),
  sqlOneMock: vi.fn(),
}))

vi.mock('../../src/lib/db', () => ({
  sql: sqlMock,
  sqlOne: sqlOneMock,
}))

import { sendEmail, verifyWebhookSignature } from '../../src/lib/email/emailit'

const ORIGINAL_ENV = { ...process.env }

beforeEach(() => {
  vi.resetAllMocks()
  process.env = { ...ORIGINAL_ENV }
  process.env.EMAILIT_API_KEY = 'test-emailit-key'
  process.env.EMAIL_FROM = 'no-reply@personalagents.com'
})

afterEach(() => {
  process.env = { ...ORIGINAL_ENV }
  vi.unstubAllGlobals()
})

const BASE_INPUT = {
  to: 'visitor@example.com',
  subject: 'Hello',
  text: 'Hello there.',
  template: 'test_template',
  dedupeKey: 'dedupe-key-1',
}

describe('sendEmail — dedupe idempotency', () => {
  it('returns the prior outcome and never calls fetch when dedupeKey is already recorded', async () => {
    sqlOneMock.mockResolvedValueOnce({
      id: 'existing-id',
      status: 'sent',
      provider_message_id: 'prov-1',
      error: null,
    })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await sendEmail(BASE_INPUT)

    expect(result).toEqual({ ok: true, code: 'deduped', emailSendId: 'existing-id' })
    expect(fetchMock).not.toHaveBeenCalled()
    // Only the lookup ran — no insert, no status update.
    expect(sqlOneMock).toHaveBeenCalledTimes(1)
    expect(sqlMock).not.toHaveBeenCalled()
  })

  it('reports a not_configured dedupe hit as not_configured without sending', async () => {
    sqlOneMock.mockResolvedValueOnce({
      id: 'existing-id',
      status: 'suppressed',
      provider_message_id: null,
      error: null,
    })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await sendEmail(BASE_INPUT)

    expect(result).toEqual({ ok: false, code: 'not_configured', emailSendId: 'existing-id' })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('sendEmail — not configured', () => {
  it('records the send as suppressed and never calls fetch when EMAILIT_API_KEY is absent', async () => {
    delete process.env.EMAILIT_API_KEY
    sqlOneMock.mockResolvedValueOnce(null) // no existing row
    sqlOneMock.mockResolvedValueOnce({ id: 'new-id' }) // insert
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await sendEmail(BASE_INPUT)

    expect(result).toEqual({ ok: false, code: 'not_configured', emailSendId: 'new-id' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(sqlMock).toHaveBeenCalledWith(
      expect.stringContaining("status = 'suppressed'"),
      ['new-id'],
    )
  })
})

describe('sendEmail — success', () => {
  it('records the send as sent on a 2xx response', async () => {
    sqlOneMock.mockResolvedValueOnce(null)
    sqlOneMock.mockResolvedValueOnce({ id: 'new-id' })
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: 'provider-message-1' }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await sendEmail(BASE_INPUT)

    expect(result).toEqual({
      ok: true,
      code: 'sent',
      emailSendId: 'new-id',
      providerMessageId: 'provider-message-1',
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://api.emailit.com/v2/emails/send')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>).authorization).toBe(
      'Bearer test-emailit-key',
    )
  })
})

describe('sendEmail — 4xx is never retried', () => {
  it('records rejected and calls fetch exactly once on a 400 response', async () => {
    sqlOneMock.mockResolvedValueOnce(null)
    sqlOneMock.mockResolvedValueOnce({ id: 'new-id' })
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      text: async () => 'invalid recipient',
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await sendEmail(BASE_INPUT)

    expect(result).toEqual({
      ok: false,
      code: 'rejected',
      emailSendId: 'new-id',
      status: 400,
      error: 'invalid recipient',
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('sendEmail — 5xx is retried up to the bound', () => {
  it('retries a 500 twice (three attempts total) then records failed', async () => {
    sqlOneMock.mockResolvedValueOnce(null)
    sqlOneMock.mockResolvedValueOnce({ id: 'new-id' })
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      text: async () => 'server error',
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await sendEmail(BASE_INPUT)

    expect(result.ok).toBe(false)
    expect(result).toMatchObject({ code: 'failed', emailSendId: 'new-id' })
    // One initial attempt plus two retries.
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('retries a network error and succeeds if a later attempt works', async () => {
    sqlOneMock.mockResolvedValueOnce(null)
    sqlOneMock.mockResolvedValueOnce({ id: 'new-id' })
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ id: 'provider-message-2' }),
      })
    vi.stubGlobal('fetch', fetchMock)

    const result = await sendEmail(BASE_INPUT)

    expect(result).toEqual({
      ok: true,
      code: 'sent',
      emailSendId: 'new-id',
      providerMessageId: 'provider-message-2',
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe('verifyWebhookSignature', () => {
  const secret = 'test-webhook-secret'
  const payload = JSON.stringify({ event: 'delivered', id: 'abc' })

  it('accepts a correctly computed signature', () => {
    const signature = createHmac('sha256', secret).update(payload).digest('hex')
    expect(verifyWebhookSignature(payload, signature, secret)).toBe(true)
  })

  it('rejects a tampered payload', () => {
    const signature = createHmac('sha256', secret).update(payload).digest('hex')
    expect(verifyWebhookSignature('{"event":"tampered"}', signature, secret)).toBe(false)
  })

  it('returns false instead of throwing on a wrong-length signature', () => {
    const truncated = createHmac('sha256', secret).update(payload).digest('hex').slice(0, 10)
    expect(() => verifyWebhookSignature(payload, truncated, secret)).not.toThrow()
    expect(verifyWebhookSignature(payload, truncated, secret)).toBe(false)
  })

  it('returns false instead of throwing on a non-hex signature', () => {
    expect(() => verifyWebhookSignature(payload, 'not-hex-at-all!!', secret)).not.toThrow()
    expect(verifyWebhookSignature(payload, 'not-hex-at-all!!', secret)).toBe(false)
  })

  it('returns false when no signature header is present', () => {
    expect(verifyWebhookSignature(payload, null, secret)).toBe(false)
  })
})
