/**
 * The two things a visitor may ask for from a finder result: the shortlist by
 * email, and help implementing it.
 *
 * The database and the Emailit adapter are mocked (the same pattern as
 * tests/unit/email.test.ts), because what these tests are about is the rules
 * around those calls, not the calls themselves:
 *
 *   - A session id alone is never enough. Ownership is proved with a
 *     high-entropy token that was only ever handed to the browser that ran the
 *     finder, and only its hash is stored.
 *   - Consent is explicit, per intent, and recorded with a version and a
 *     timestamp. Marketing is a separate decision that defaults to off.
 *   - A retry never sends a second message.
 *   - "Sent" is only ever said when Emailit said so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

const { sqlMock, sqlOneMock, sendEmailMock, subscribeMock, publishableClaimsMock, rateLimitMock } =
  vi.hoisted(() => ({
    sqlMock: vi.fn(),
    sqlOneMock: vi.fn(),
    sendEmailMock: vi.fn(),
    subscribeMock: vi.fn(),
    publishableClaimsMock: vi.fn(),
    rateLimitMock: vi.fn(),
  }))

vi.mock('../../src/lib/db', () => ({ sql: sqlMock, sqlOne: sqlOneMock }))
vi.mock('../../src/lib/email/emailit', () => ({ sendEmail: sendEmailMock }))
vi.mock('../../src/lib/email/subscriptions', () => ({
  subscribe: subscribeMock,
  checkRateLimit: rateLimitMock,
}))
vi.mock('../../src/lib/evidence/publication', () => ({
  publishableClaims: publishableClaimsMock,
}))

import { persistRecommendationSession } from '../../src/lib/recommendation'
import {
  ASSISTANCE_CONSENT_VERSION,
  MARKETING_CONSENT_VERSION,
  SUMMARY_CONSENT_VERSION,
  requestImplementationAssistance,
  requestRecommendationSummary,
} from '../../src/lib/recommendation/followups'

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')
const MIGRATION = readFileSync(
  path.join(REPO_ROOT, 'migrations/0009_finder_followups.sql'),
  'utf8',
)

const SESSION_ID = '11111111-1111-4111-8111-111111111111'
const TOKEN = 'a'.repeat(64)
const TOKEN_HASH = createHash('sha256').update(TOKEN).digest('hex')

const SESSION_ROW = {
  id: SESSION_ID,
  rubric_version: 'rubric-2026-08',
  answers: { local_data_storage: 'required' },
  result: {
    options: [
      {
        platformId: 'p-1',
        platformSlug: 'alpha-agent',
        platformName: 'Alpha Agent',
        score: 0.82,
        criteria: [
          {
            key: 'local_data_storage',
            label: 'Keeps data local',
            matched: true as const,
            claimId: 'claim-local',
            statement: 'Stored on the device.',
            sourceUrl: 'https://alpha.example/a',
            rawScore: 1,
          },
        ],
      },
    ],
  },
  created_at: new Date('2026-08-04T09:30:00.000Z'),
}

const CLAIM = {
  id: 'claim-local',
  statement: 'Stored on the device.',
  sourceUrl: 'https://alpha.example/a',
  verifiedAt: new Date('2026-07-28T00:00:00.000Z'),
}

function summaryInput(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: SESSION_ID,
    accessToken: TOKEN,
    email: 'visitor@example.com',
    summaryConsent: true,
    marketingOptIn: false,
    honeypot: '',
    clientKey: '203.0.113.1',
    ...overrides,
  }
}

function assistanceInput(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: SESSION_ID,
    accessToken: TOKEN,
    email: 'visitor@example.com',
    contactConsent: true,
    notes: 'I want help connecting my calendar.',
    honeypot: '',
    clientKey: '203.0.113.1',
    ...overrides,
  }
}

/** Session lookup succeeds, the request row is new, and nothing was sent before. */
function happyPathDb(requestId = 'req-1') {
  sqlOneMock
    .mockResolvedValueOnce(SESSION_ROW) // ownership check
    .mockResolvedValueOnce({ id: requestId, status: 'pending' }) // insert returning
}

beforeEach(() => {
  vi.resetAllMocks()
  rateLimitMock.mockResolvedValue(true)
  publishableClaimsMock.mockResolvedValue([CLAIM])
  sendEmailMock.mockResolvedValue({
    ok: true,
    code: 'sent',
    emailSendId: 'send-1',
    providerMessageId: 'prov-1',
  })
  subscribeMock.mockResolvedValue({ ok: true })
})

afterEach(() => {
  vi.resetAllMocks()
})

// ---------------------------------------------------------------------------
// Migration
// ---------------------------------------------------------------------------

describe('migration 0009', () => {
  it('stores only the hash of a session access token, never the token', () => {
    expect(MIGRATION).toContain('access_token_sha256')
    expect(MIGRATION).toMatch(/access_token_sha256[\s\S]{0,200}\^\[0-9a-f\]\{64\}\$/)
  })

  it('records consent version and timestamp for each intent', () => {
    expect(MIGRATION).toContain('summary_consent_version')
    expect(MIGRATION).toContain('summary_consent_at')
    expect(MIGRATION).toContain('marketing_consent_version')
    expect(MIGRATION).toContain('contact_consent_version')
    expect(MIGRATION).toContain('contact_consent_at')
  })

  it('makes a repeat request for the same session and address a constraint, not a duplicate', () => {
    expect(MIGRATION).toMatch(/CREATE UNIQUE INDEX[\s\S]{0,200}recommendation_summary_requests/)
  })

  it('grants the application only what it needs on the new table', () => {
    expect(MIGRATION).toContain(
      'GRANT SELECT, INSERT, UPDATE ON recommendation_summary_requests TO app_user',
    )
    // The session row is written once at finder time and updated never; the
    // token is issued in the same INSERT.
    expect(MIGRATION).not.toContain('GRANT UPDATE ON recommendation_sessions')
  })
})

// ---------------------------------------------------------------------------
// Issuing the ownership token
// ---------------------------------------------------------------------------

describe('persistRecommendationSession', () => {
  const params = {
    rubricVersion: 'rubric-2026-08',
    answers: { local_data_storage: 'required' as const },
    result: SESSION_ROW.result,
  }

  it('hands the browser a 256-bit token and stores only its hash', async () => {
    sqlOneMock.mockResolvedValueOnce({ id: SESSION_ID })

    const issued = await persistRecommendationSession(params)

    expect(issued.sessionId).toBe(SESSION_ID)
    expect(issued.accessToken).toMatch(/^[0-9a-f]{64}$/)

    const [, insertParams] = sqlOneMock.mock.calls[0] as [string, unknown[]]
    expect(insertParams).not.toContain(issued.accessToken)
    expect(insertParams).toContain(
      createHash('sha256').update(issued.accessToken).digest('hex'),
    )
  })

  it('gives the token a bounded lifetime rather than an open-ended one', async () => {
    sqlOneMock.mockResolvedValueOnce({ id: SESSION_ID })

    await persistRecommendationSession(params)

    const [text, insertParams] = sqlOneMock.mock.calls[0] as [string, unknown[]]
    expect(text).toContain('access_expires_at')
    const expiry = insertParams.find((p): p is Date => p instanceof Date)
    expect(expiry).toBeDefined()
    expect(expiry!.getTime()).toBeGreaterThan(Date.now())
  })

  it('issues a different token for every session', async () => {
    sqlOneMock.mockResolvedValue({ id: SESSION_ID })

    const first = await persistRecommendationSession(params)
    const second = await persistRecommendationSession(params)

    expect(first.accessToken).not.toBe(second.accessToken)
  })
})

// ---------------------------------------------------------------------------
// Ownership
// ---------------------------------------------------------------------------

describe('requestRecommendationSummary — ownership', () => {
  it('refuses a session id presented without its token', async () => {
    const result = await requestRecommendationSummary(
      summaryInput({ accessToken: '' }),
    )

    expect(result).toEqual({ ok: false, code: 'not_authorised' })
    expect(sqlOneMock).not.toHaveBeenCalled()
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('refuses when no session matches the token, and never reveals which part was wrong', async () => {
    sqlOneMock.mockResolvedValueOnce(null)

    const result = await requestRecommendationSummary(
      summaryInput({ accessToken: 'b'.repeat(64) }),
    )

    expect(result).toEqual({ ok: false, code: 'not_authorised' })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('matches on the hash of the token, and never sends the raw token to the database', async () => {
    happyPathDb()

    await requestRecommendationSummary(summaryInput())

    const [text, params] = sqlOneMock.mock.calls[0] as [string, unknown[]]
    expect(text).toContain('access_token_sha256')
    expect(params).toContain(TOKEN_HASH)
    expect(params).not.toContain(TOKEN)
  })
})

// ---------------------------------------------------------------------------
// Consent
// ---------------------------------------------------------------------------

describe('requestRecommendationSummary — consent', () => {
  it('refuses to send when delivery consent was not given', async () => {
    const result = await requestRecommendationSummary(
      summaryInput({ summaryConsent: false }),
    )

    expect(result).toEqual({ ok: false, code: 'consent_required' })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('records the consent version and timestamp it was given under', async () => {
    happyPathDb()

    await requestRecommendationSummary(summaryInput())

    const [, params] = sqlOneMock.mock.calls[1] as [string, unknown[]]
    expect(params).toContain(SUMMARY_CONSENT_VERSION)
    expect(params.some((p) => p instanceof Date)).toBe(true)
  })

  it('does not subscribe anyone to marketing that did not separately ask for it', async () => {
    happyPathDb()

    await requestRecommendationSummary(summaryInput({ marketingOptIn: false }))

    expect(subscribeMock).not.toHaveBeenCalled()
  })

  it('subscribes only when marketing was separately selected, under its own consent version', async () => {
    happyPathDb()

    await requestRecommendationSummary(summaryInput({ marketingOptIn: true }))

    expect(subscribeMock).toHaveBeenCalledWith('visitor@example.com', '/quiz/')
    const [, params] = sqlOneMock.mock.calls[1] as [string, unknown[]]
    expect(params).toContain(MARKETING_CONSENT_VERSION)
  })
})

// ---------------------------------------------------------------------------
// Abuse controls
// ---------------------------------------------------------------------------

describe('requestRecommendationSummary — abuse controls', () => {
  it('rejects a filled honeypot without touching the database or the provider', async () => {
    const result = await requestRecommendationSummary(
      summaryInput({ honeypot: 'https://spam.example' }),
    )

    expect(result).toEqual({ ok: false, code: 'invalid' })
    expect(sqlOneMock).not.toHaveBeenCalled()
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('stops at the rate limit before reading the session', async () => {
    rateLimitMock.mockResolvedValue(false)

    const result = await requestRecommendationSummary(summaryInput())

    expect(result).toEqual({ ok: false, code: 'rate_limited' })
    expect(sqlOneMock).not.toHaveBeenCalled()
    expect(sendEmailMock).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Delivery honesty
// ---------------------------------------------------------------------------

describe('requestRecommendationSummary — delivery', () => {
  it('sends the deterministic summary and reports sent only when the provider accepted it', async () => {
    happyPathDb()

    const result = await requestRecommendationSummary(summaryInput())

    expect(result).toEqual({ ok: true, code: 'sent' })
    const [payload] = sendEmailMock.mock.calls[0] as [Record<string, string | undefined>]
    expect(payload.to).toBe('visitor@example.com')
    expect(payload.text).toContain('Stored on the device.')
    expect(payload.text).toContain('verified 2026-07-28')
    expect(payload.dedupeKey).toContain('req-1')
  })

  it('never quotes a claim that is no longer publishable', async () => {
    happyPathDb()
    publishableClaimsMock.mockResolvedValue([])

    await requestRecommendationSummary(summaryInput())

    const [payload] = sendEmailMock.mock.calls[0] as [Record<string, string | undefined>]
    expect(payload.text).not.toContain('Stored on the device.')
    expect((payload.text ?? "").toLowerCase()).toContain('withheld')
  })

  it('reports a provider outage as a failure and records it, rather than claiming delivery', async () => {
    happyPathDb()
    sendEmailMock.mockResolvedValue({
      ok: false,
      code: 'failed',
      emailSendId: 'send-1',
      error: 'HTTP 500',
    })

    const result = await requestRecommendationSummary(summaryInput())

    expect(result).toEqual({ ok: false, code: 'provider_failed' })
    expect(sqlMock).toHaveBeenCalledWith(
      expect.stringContaining("status = 'failed'"),
      expect.arrayContaining(['req-1']),
    )
  })

  it('reports an unconfigured provider as unconfigured, not as sent', async () => {
    happyPathDb()
    sendEmailMock.mockResolvedValue({
      ok: false,
      code: 'not_configured',
      emailSendId: 'send-1',
    })

    const result = await requestRecommendationSummary(summaryInput())

    expect(result).toEqual({ ok: false, code: 'provider_not_configured' })
  })

  it('does not send a second message when the same request was already delivered', async () => {
    sqlOneMock
      .mockResolvedValueOnce(SESSION_ROW)
      .mockResolvedValueOnce({ id: 'req-1', status: 'sent' })

    const result = await requestRecommendationSummary(summaryInput())

    expect(result).toEqual({ ok: true, code: 'already_sent' })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Implementation assistance
// ---------------------------------------------------------------------------

describe('requestImplementationAssistance', () => {
  it('refuses without its own contact consent, which the summary consent does not stand in for', async () => {
    const result = await requestImplementationAssistance(
      assistanceInput({ contactConsent: false }),
    )

    expect(result).toEqual({ ok: false, code: 'consent_required' })
    expect(sqlOneMock).not.toHaveBeenCalled()
  })

  it('refuses a request that cannot prove it owns the session', async () => {
    sqlOneMock.mockResolvedValueOnce(null)

    const result = await requestImplementationAssistance(assistanceInput())

    expect(result).toEqual({ ok: false, code: 'not_authorised' })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('records the request against the same session, under its own consent version', async () => {
    happyPathDb('assist-1')

    const result = await requestImplementationAssistance(assistanceInput())

    expect(result).toEqual({ ok: true, code: 'received' })
    const [text, params] = sqlOneMock.mock.calls[1] as [string, unknown[]]
    expect(text).toContain('consultation_requests')
    expect(params).toContain('implementation_assistance')
    expect(params).toContain(ASSISTANCE_CONSENT_VERSION)
    expect(params).toContain(SESSION_ID)
  })

  it('acknowledges without implying a purchase or a guaranteed follow-up', async () => {
    happyPathDb('assist-1')

    await requestImplementationAssistance(assistanceInput())

    const [payload] = sendEmailMock.mock.calls[0] as [Record<string, string | undefined>]
    const body = (payload.text ?? "").toLowerCase()
    expect(body).not.toMatch(/\b(purchase|invoice|payment|booked|guarantee)\b/)
    expect(body).toContain('not')
  })

  it('does not record or acknowledge twice when the same request is retried', async () => {
    sqlOneMock
      .mockResolvedValueOnce(SESSION_ROW)
      .mockResolvedValueOnce({ id: 'assist-1', status: 'received' })
    sendEmailMock.mockResolvedValue({ ok: true, code: 'deduped', emailSendId: 'send-1' })

    const result = await requestImplementationAssistance(assistanceInput())

    expect(result).toEqual({ ok: true, code: 'received' })
    // The acknowledgement is deduped by the adapter rather than re-sent.
    const [payload] = sendEmailMock.mock.calls[0] as [Record<string, string | undefined>]
    expect(payload.dedupeKey).toContain('assist-1')
  })
})
