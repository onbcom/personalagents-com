/**
 * Oravoice adapter tests.
 *
 * The load-bearing assertion in this file is that with the feature flag
 * unset (or partially configured), `startOutboundCall` makes NO outbound
 * request — every disabled-path test asserts the stubbed `fetch` was never
 * called, not just that the function returned a particular value, because a
 * caller could get the right return value from a code path that still leaked
 * a network call. `voiceEnabled()` itself already has its own coverage
 * elsewhere; this file is about what the voice adapter does with that
 * signal.
 */
import { createHmac } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PublishableClaim } from '../../src/lib/evidence/publication'
import {
  buildVoiceBrief,
  startOutboundCall,
  verifyOravoiceWebhookSignature,
} from '../../src/lib/voice/oravoice'

const ORIGINAL_ENV = { ...process.env }

function clearVoiceEnv(): void {
  delete process.env.NEXT_PUBLIC_VOICE_ENABLED
  delete process.env.ORAVOICE_API_KEY
  delete process.env.ORAVOICE_AGENT_ID
  delete process.env.ORAVOICE_WEBHOOK_SECRET
}

beforeEach(() => {
  vi.resetAllMocks()
  process.env = { ...ORIGINAL_ENV }
  clearVoiceEnv()
})

afterEach(() => {
  process.env = { ...ORIGINAL_ENV }
  vi.unstubAllGlobals()
})

const CALL_INPUT = {
  toE164: '+15551234567',
  brief: { platformId: 'platform-1', facts: [] },
  dedupeKey: 'call-dedupe-1',
}

describe('startOutboundCall — stays off unless fully enabled', () => {
  it('makes no request and returns voice_disabled with everything unset', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await startOutboundCall(CALL_INPUT)

    expect(result).toEqual({ ok: false, code: 'voice_disabled' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('makes no request when the flag is true but a secret is missing', async () => {
    process.env.NEXT_PUBLIC_VOICE_ENABLED = 'true'
    process.env.ORAVOICE_API_KEY = 'key'
    process.env.ORAVOICE_AGENT_ID = 'agent'
    // ORAVOICE_WEBHOOK_SECRET intentionally left unset.
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await startOutboundCall(CALL_INPUT)

    expect(result).toEqual({ ok: false, code: 'voice_disabled' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('makes no request when all secrets are set but the flag is not exactly "true"', async () => {
    process.env.NEXT_PUBLIC_VOICE_ENABLED = '1'
    process.env.ORAVOICE_API_KEY = 'key'
    process.env.ORAVOICE_AGENT_ID = 'agent'
    process.env.ORAVOICE_WEBHOOK_SECRET = 'secret'
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await startOutboundCall(CALL_INPUT)

    expect(result).toEqual({ ok: false, code: 'voice_disabled' })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('startOutboundCall — enabled', () => {
  beforeEach(() => {
    process.env.NEXT_PUBLIC_VOICE_ENABLED = 'true'
    process.env.ORAVOICE_API_KEY = 'key'
    process.env.ORAVOICE_AGENT_ID = 'agent'
    process.env.ORAVOICE_WEBHOOK_SECRET = 'secret'
  })

  it('calls the provider and returns started on success', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: 'call-123' }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await startOutboundCall(CALL_INPUT)

    expect(result).toEqual({ ok: true, code: 'started', providerCallId: 'call-123' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://api.oravoice.ai/v1/calls')
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer key')
  })

  it('returns rejected on a 4xx response without retrying', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 422,
      statusText: 'Unprocessable Entity',
      text: async () => 'invalid number',
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await startOutboundCall(CALL_INPUT)

    expect(result).toEqual({
      ok: false,
      code: 'rejected',
      status: 422,
      error: 'invalid number',
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('returns failed on a network error', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('network down'))
    vi.stubGlobal('fetch', fetchMock)

    const result = await startOutboundCall(CALL_INPUT)

    expect(result).toEqual({ ok: false, code: 'failed', error: 'network down' })
  })
})

describe('buildVoiceBrief', () => {
  function claim(overrides: Partial<PublishableClaim>): PublishableClaim {
    return {
      id: 'claim-1',
      platformId: 'platform-1',
      attribute: 'pricing.monthly',
      valueText: null,
      valueNumber: '20',
      valueBoolean: null,
      unit: 'USD/month',
      statement: 'Costs $20/month.',
      sourceExcerpt: 'Pricing page excerpt.',
      verifiedAt: new Date('2026-01-01'),
      expiresAt: new Date('2027-01-01'),
      sourceUrl: 'https://vendor.example.com/pricing',
      sourceTitle: 'Pricing',
      sourcePublisher: 'Vendor',
      sourceCapturedAt: new Date('2026-01-01'),
      sourceStorageKey: 'sources/abc',
      sourceContentSha256: 'a'.repeat(64),
      ...overrides,
    }
  }

  it('includes only facts for the requested platform, mapped to statement + source', () => {
    const claims = [
      claim({ id: 'a', platformId: 'platform-1', attribute: 'pricing.monthly' }),
      claim({ id: 'b', platformId: 'platform-2', attribute: 'pricing.monthly' }),
    ]

    const brief = buildVoiceBrief('platform-1', claims)

    expect(brief.platformId).toBe('platform-1')
    expect(brief.facts).toEqual([
      {
        attribute: 'pricing.monthly',
        statement: 'Costs $20/month.',
        sourceUrl: 'https://vendor.example.com/pricing',
      },
    ])
  })

  it('returns an empty fact list for a platform with no publishable claims', () => {
    const brief = buildVoiceBrief('platform-3', [claim({ platformId: 'platform-1' })])
    expect(brief.facts).toEqual([])
  })
})

describe('verifyOravoiceWebhookSignature', () => {
  const secret = 'oravoice-webhook-secret'
  const payload = JSON.stringify({ event: 'call.completed', callId: 'call-123' })

  it('accepts a correctly computed signature', () => {
    const signature = createHmac('sha256', secret).update(payload).digest('hex')
    expect(verifyOravoiceWebhookSignature(payload, signature, secret)).toBe(true)
  })

  it('returns false instead of throwing on a wrong-length signature', () => {
    const truncated = createHmac('sha256', secret).update(payload).digest('hex').slice(0, 8)
    expect(() => verifyOravoiceWebhookSignature(payload, truncated, secret)).not.toThrow()
    expect(verifyOravoiceWebhookSignature(payload, truncated, secret)).toBe(false)
  })

  it('returns false when no signature header is present', () => {
    expect(verifyOravoiceWebhookSignature(payload, null, secret)).toBe(false)
  })
})
