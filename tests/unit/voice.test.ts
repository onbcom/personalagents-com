/**
 * VoiceGenie.ai adapter tests.
 *
 * The load-bearing assertion in this file is that with the feature flag unset
 * (or partially configured), no exported function makes an outbound request —
 * every disabled-path test asserts the stubbed `fetch` was never called, not
 * just that the function returned a particular value, because a caller could
 * get the right return value from a code path that still leaked a network
 * call. `voiceEnabled()` itself already has its own coverage elsewhere; this
 * file is about what the voice adapter does with that signal.
 *
 * The second theme is that the webhook payload is treated as untrusted.
 * VoiceGenie documents no signature, HMAC, or shared secret for its post-call
 * webhook, so these tests pin the behaviour that the payload is parsed into
 * caller-supplied intake answers and never into anything fact-shaped.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import type { PublishableClaim } from '../../src/lib/evidence/publication'
import {
  buildVoiceBrief,
  getCallAnalysis,
  parseVoiceGenieWebhook,
  startOutboundCall,
} from '../../src/lib/voice/voicegenie'

const ORIGINAL_ENV = { ...process.env }

function clearVoiceEnv(): void {
  delete process.env.NEXT_PUBLIC_VOICE_ENABLED
  delete process.env.VOICEGENIE_API_KEY
  delete process.env.VOICEGENIE_WORKSPACE_ID
  delete process.env.VOICEGENIE_CAMPAIGN_ID
}

function enableVoice(): void {
  process.env.NEXT_PUBLIC_VOICE_ENABLED = 'true'
  process.env.VOICEGENIE_API_KEY = 'key'
  process.env.VOICEGENIE_WORKSPACE_ID = 'workspace'
  process.env.VOICEGENIE_CAMPAIGN_ID = 'campaign'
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
}

describe('startOutboundCall — stays off unless fully enabled', () => {
  it('makes no request and returns voice_disabled with everything unset', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await startOutboundCall(CALL_INPUT)

    expect(result).toEqual({ ok: false, code: 'voice_disabled' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('makes no request when the flag is true but the campaign id is missing', async () => {
    process.env.NEXT_PUBLIC_VOICE_ENABLED = 'true'
    process.env.VOICEGENIE_API_KEY = 'key'
    process.env.VOICEGENIE_WORKSPACE_ID = 'workspace'
    // VOICEGENIE_CAMPAIGN_ID intentionally left unset.
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await startOutboundCall(CALL_INPUT)

    expect(result).toEqual({ ok: false, code: 'voice_disabled' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('makes no request when all secrets are set but the flag is not exactly "true"', async () => {
    enableVoice()
    process.env.NEXT_PUBLIC_VOICE_ENABLED = '1'
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await startOutboundCall(CALL_INPUT)

    expect(result).toEqual({ ok: false, code: 'voice_disabled' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('keeps post-call retrieval off too', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await getCallAnalysis({ customerNumber: '+15551234567' })

    expect(result).toEqual({ ok: false, code: 'voice_disabled' })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('startOutboundCall — enabled', () => {
  beforeEach(enableVoice)

  it('posts credentials in the JSON body, not an auth header', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({}),
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await startOutboundCall(CALL_INPUT)

    expect(result).toEqual({
      ok: true,
      code: 'started',
      campaignId: 'campaign',
      customerNumber: '+15551234567',
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(
      'https://core-saas.voicegenie.ai/api/v1/publicRestApiActions/placeCall',
    )
    // VoiceGenie authenticates via the HTTPS payload, so there must be no
    // Authorization header carrying the key.
    expect((init.headers as Record<string, string>).authorization).toBeUndefined()
    expect(JSON.parse(init.body as string)).toEqual({
      apiKey: 'key',
      workspaceId: 'workspace',
      campaignId: 'campaign',
      customerNumber: '+15551234567',
      customerInformation: { platformId: 'platform-1' },
    })
  })

  it('refuses a customer number that is not bare E.164 without making a request', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await startOutboundCall({ ...CALL_INPUT, toE164: '+1 555 123-4567' })

    expect(result).toEqual({ ok: false, code: 'invalid_number' })
    expect(fetchMock).not.toHaveBeenCalled()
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

describe('getCallAnalysis — post-call retrieval', () => {
  beforeEach(enableVoice)

  it('asks for the analysis action keyed by campaign and customer number', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        Transcript: 'agent: hello',
        Duration: 120,
        AnswersToQuestion: { Question1: 'email triage', Question2: 'under $50' },
      }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await getCallAnalysis({ customerNumber: '+15551234567' })

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(
      'https://core-saas.voicegenie.ai/api/v1/publicRestApiActions/callAnalysisOrStatus',
    )
    expect(JSON.parse(init.body as string)).toEqual({
      apiKey: 'key',
      workspaceId: 'workspace',
      campaignId: 'campaign',
      customerNumber: '+15551234567',
      action: 'analysis',
    })
    expect(result).toEqual({
      ok: true,
      code: 'retrieved',
      intake: {
        phoneNumber: null,
        transcript: 'agent: hello',
        durationSeconds: 120,
        informationGathered: null,
        answers: [
          { question: 'Question1', answer: 'email triage' },
          { question: 'Question2', answer: 'under $50' },
        ],
      },
    })
  })

  it('can ask for status instead of analysis', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({}),
    })
    vi.stubGlobal('fetch', fetchMock)

    await getCallAnalysis({ customerNumber: '+15551234567', action: 'status' })

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(init.body as string).action).toBe('status')
  })

  it('returns unreadable rather than throwing when the body is not the documented shape', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => 'not an object',
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await getCallAnalysis({ customerNumber: '+15551234567' })

    expect(result.ok).toBe(false)
    expect(result).toMatchObject({ code: 'unreadable' })
  })
})

describe('parseVoiceGenieWebhook — untrusted caller input', () => {
  it('normalises the documented payload into provider-neutral intake', () => {
    const result = parseVoiceGenieWebhook({
      Transcript: 'agent: hello',
      PhoneNumber: '+15551234567',
      CustomerSpecificData: { first_name: 'Sam' },
      Duration: 240,
      InformationGathered: 'wants email triage',
      AnswersToQuestion: { Question1: 'email triage', Question2: 'under $50' },
    })

    expect(result).toEqual({
      ok: true,
      intake: {
        phoneNumber: '+15551234567',
        transcript: 'agent: hello',
        durationSeconds: 240,
        informationGathered: 'wants email triage',
        answers: [
          { question: 'Question1', answer: 'email triage' },
          { question: 'Question2', answer: 'under $50' },
        ],
      },
    })
  })

  it('accepts a payload with only the fields VoiceGenie happens to send', () => {
    const result = parseVoiceGenieWebhook({ PhoneNumber: '+15551234567' })

    expect(result.ok).toBe(true)
    expect(result.ok && result.intake.answers).toEqual([])
    expect(result.ok && result.intake.transcript).toBeNull()
  })

  it('rejects a non-object payload instead of throwing', () => {
    expect(parseVoiceGenieWebhook('nope')).toEqual({ ok: false, code: 'invalid_payload' })
    expect(parseVoiceGenieWebhook(null)).toEqual({ ok: false, code: 'invalid_payload' })
  })

  it('drops answer entries that are not strings rather than coercing them', () => {
    const result = parseVoiceGenieWebhook({
      AnswersToQuestion: { Question1: 'email triage', Question2: { nested: true } },
    })

    expect(result.ok && result.intake.answers).toEqual([
      { question: 'Question1', answer: 'email triage' },
    ])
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
