/**
 * Implementation-assistance requests, and the alert that tells a human one exists.
 *
 * The defect this covers is not subtle: `consultation_requests` had two writers
 * and no readers, and `OWNER_ALERT_EMAIL` was declared in the environment and
 * referenced by no code. A visitor could ask to pay for help and nobody would
 * ever be told. So what these tests are about is the promise that a request
 * reaches a person — and, just as importantly, that when it cannot, the record
 * says so instead of implying it did.
 *
 * The database and the Emailit adapter are mocked, the same pattern as
 * tests/unit/finder-followups.test.ts, because every rule here is about the
 * order and the content of those calls rather than the calls themselves:
 *
 *   - No owner address configured means "not_configured" recorded, and no send.
 *   - "sent" is written only when Emailit said so.
 *   - A second visitor submission does not produce a second alert.
 *   - A retry is bounded, claimed atomically, and cannot ride on another
 *     attempt's dedupe key.
 *   - The alert carries the minimum a person needs to act, and never the
 *     visitor's free-text notes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const { sqlMock, sqlOneMock, sendEmailMock } = vi.hoisted(() => ({
  sqlMock: vi.fn(),
  sqlOneMock: vi.fn(),
  sendEmailMock: vi.fn(),
}))

vi.mock('../../src/lib/db', () => ({ sql: sqlMock, sqlOne: sqlOneMock }))
vi.mock('../../src/lib/email/emailit', () => ({ sendEmail: sendEmailMock }))

import {
  MAX_OWNER_ALERT_ATTEMPTS,
  listImplementationRequests,
  notifyOwnerOfAssistanceRequest,
} from '../../src/lib/consultations/requests'
import { ownerAlertEmail } from '../../src/lib/env'
import { reportQueueReadFailure } from '../../src/app/admin/requests/labels'

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')
const MIGRATION = readFileSync(path.join(REPO_ROOT, 'migrations/0015_owner_alerts.sql'), 'utf8')

const REQUEST_ID = '22222222-2222-4222-8222-222222222222'
const SESSION_ID = '11111111-1111-4111-8111-111111111111'
/** A voice consultation sharing `consultation_requests`, owed no alert, ever. */
const CONSULTATION_ID = '33333333-3333-4333-8333-333333333333'
/** Well-formed, and names nothing. */
const UNKNOWN_ID = '44444444-4444-4444-8444-444444444444'

/** The row the claiming UPDATE returns when this call won the claim. */
function claimed(attempts = 1, overrides: Record<string, unknown> = {}) {
  return {
    id: REQUEST_ID,
    session_id: SESSION_ID,
    email: 'visitor@example.com',
    intent: 'implementation_assistance',
    notes: 'Please help me connect my calendar; my account number is 4111 1111 1111 1111.',
    contact_consent_version: 'implementation-contact-2026-08',
    contact_consent_at: new Date('2026-08-06T10:00:00.000Z'),
    created_at: new Date('2026-08-06T10:00:00.000Z'),
    owner_alert_attempts: attempts,
    ...overrides,
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  process.env.OWNER_ALERT_EMAIL = 'Alerts@PersonalAgents.com'
  process.env.NEXT_PUBLIC_SITE_URL = 'https://personalagents.com'
  sendEmailMock.mockResolvedValue({
    ok: true,
    code: 'sent',
    emailSendId: 'send-1',
    providerMessageId: 'prov-1',
  })
  sqlMock.mockResolvedValue([])
})

afterEach(() => {
  delete process.env.OWNER_ALERT_EMAIL
  delete process.env.NEXT_PUBLIC_SITE_URL
  vi.resetAllMocks()
})

// ---------------------------------------------------------------------------
// Migration
// ---------------------------------------------------------------------------

describe('migration 0015', () => {
  it('tracks alert state, attempts, provider identity and the last error', () => {
    expect(MIGRATION).toContain('owner_alert_state')
    expect(MIGRATION).toContain('owner_alert_attempts')
    expect(MIGRATION).toContain('owner_alert_email_send_id')
    expect(MIGRATION).toContain('owner_alert_error')
    expect(MIGRATION).toContain('owner_alert_last_attempt_at')
  })

  it('leaves every existing contact and consent row meaning exactly what it meant', () => {
    // Forward-only, additive: no consent, contact, or intent column may be
    // dropped or rewritten by the migration that adds alerting.
    expect(MIGRATION).not.toMatch(/DROP\s+(TABLE|COLUMN)/i)
    expect(MIGRATION).not.toMatch(/DELETE\s+FROM/i)
    expect(MIGRATION).not.toMatch(/ALTER\s+TABLE\s+consultation_requests\s+DROP/i)
    // A row written before this feature existed was never owed an alert, so the
    // default may not be a state that claims one is outstanding.
    expect(MIGRATION).toMatch(/owner_alert_state[\s\S]{0,120}DEFAULT 'not_requested'/)
  })

  it('constrains the alert state to the outcomes the code can actually produce', () => {
    expect(MIGRATION).toMatch(
      /CHECK \(owner_alert_state IN \('not_requested', 'pending', 'sending', 'sent', 'failed', 'not_configured'\)\)/,
    )
  })

  it('makes the operator queue readable without a table scan', () => {
    expect(MIGRATION).toMatch(/CREATE INDEX[\s\S]{0,200}consultation_requests/)
  })
})

// ---------------------------------------------------------------------------
// Owner address
// ---------------------------------------------------------------------------

describe('ownerAlertEmail', () => {
  it('is null when unset, so an unconfigured deployment is not a crash', () => {
    delete process.env.OWNER_ALERT_EMAIL
    expect(ownerAlertEmail()).toBeNull()
  })

  it('is null when the configured value is not an address, rather than mailing garbage', () => {
    process.env.OWNER_ALERT_EMAIL = 'mike at onlinebusiness dot com'
    expect(ownerAlertEmail()).toBeNull()
  })

  it('normalises case so the same mailbox is one mailbox', () => {
    expect(ownerAlertEmail()).toBe('alerts@personalagents.com')
  })
})

// ---------------------------------------------------------------------------
// No owner configured
// ---------------------------------------------------------------------------

describe('notifyOwnerOfAssistanceRequest — no owner configured', () => {
  it('records the request as unalerted and sends nothing at all', async () => {
    delete process.env.OWNER_ALERT_EMAIL
    // The write reports whether it matched a row, because a statement that
    // cannot say whether the request exists cannot tell the truth about it.
    sqlOneMock.mockResolvedValue({ id: REQUEST_ID })

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    expect(outcome).toEqual({ ok: false, code: 'not_configured' })
    expect(sendEmailMock).not.toHaveBeenCalled()
    expect(sqlOneMock).toHaveBeenCalledWith(
      expect.stringContaining("owner_alert_state = 'not_configured'"),
      expect.arrayContaining([REQUEST_ID]),
    )
  })

  it('does not burn a bounded attempt on a deployment that has nowhere to send', async () => {
    delete process.env.OWNER_ALERT_EMAIL
    sqlOneMock.mockResolvedValue({ id: REQUEST_ID })

    await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    // Routing this path through the claiming UPDATE would consume one of the
    // five attempts a request ever gets, so fixing the configuration later
    // would leave a request that could no longer be alerted.
    const consuming = [...sqlOneMock.mock.calls, ...sqlMock.mock.calls].filter(([text]) =>
      /owner_alert_attempts\s*=\s*owner_alert_attempts\s*\+/.test(String(text)),
    )
    expect(consuming).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Which row an alert may touch, and what an id means
// ---------------------------------------------------------------------------

/**
 * A database stand-in that answers the intent predicate instead of ignoring it.
 *
 * The defect these tests exist to catch is a statement that reaches the right
 * id through the wrong WHERE clause, and a mock returning a fixed row whatever
 * the SQL says cannot fail on that mutation — the return value is not what is
 * wrong. So this fake holds the two kinds of row that share
 * `consultation_requests`, one assistance request and one voice consultation,
 * and applies each statement's own intent predicate to them. Drop
 * `AND intent = 'implementation_assistance'` from any statement and the
 * consultation row starts matching, which is precisely the production
 * behaviour under test.
 *
 * `id` is `$1` in every statement in the module, which is what makes reading
 * the parameter list this simply legitimate.
 */
const TABLE: Record<string, Record<string, unknown>> = {
  [REQUEST_ID]: { ...claimed(1), intent: 'implementation_assistance', owner_alert_state: 'pending' },
  [CONSULTATION_ID]: {
    ...claimed(0, { id: CONSULTATION_ID, session_id: null, notes: null }),
    intent: 'consultation',
    owner_alert_state: 'not_requested',
  },
}

function rowMatching(text: string, params: readonly unknown[]): Record<string, unknown> | null {
  const row = TABLE[String(params[0])]
  if (!row) return null
  const scopedToAssistance = /intent\s*=\s*'implementation_assistance'/.test(text)
  if (scopedToAssistance && row.intent !== 'implementation_assistance') return null
  return { ...row }
}

describe('notifyOwnerOfAssistanceRequest — which row an id names', () => {
  beforeEach(() => {
    sqlOneMock.mockImplementation(async (text: string, params: readonly unknown[] = []) =>
      rowMatching(text, params),
    )
  })

  describe('with no owner address configured', () => {
    beforeEach(() => {
      delete process.env.OWNER_ALERT_EMAIL
    })

    it('records the assistance request as having nowhere to send', async () => {
      const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

      expect(outcome).toEqual({ ok: false, code: 'not_configured' })
    })

    it('will not stamp alert state on a voice consultation sharing the table', async () => {
      const outcome = await notifyOwnerOfAssistanceRequest(CONSULTATION_ID)

      // 'not_requested' is that row saying it was never owed an alert. Nothing
      // here may overwrite that, and nothing here may imply the row is one of
      // the requests an operator is meant to work.
      expect(outcome).toEqual({ ok: false, code: 'unknown_request' })
      expect(sendEmailMock).not.toHaveBeenCalled()
    })

    it('does not describe a request that does not exist as one still waiting', async () => {
      const outcome = await notifyOwnerOfAssistanceRequest(UNKNOWN_ID)

      expect(outcome).toEqual({ ok: false, code: 'unknown_request' })
    })
  })

  describe('with an owner address configured', () => {
    it('alerts about the assistance request', async () => {
      const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

      expect(outcome).toEqual({ ok: true, code: 'sent' })
    })

    it('says a voice consultation id names no assistance request', async () => {
      const outcome = await notifyOwnerOfAssistanceRequest(CONSULTATION_ID)

      expect(outcome).toEqual({ ok: false, code: 'unknown_request' })
      expect(sendEmailMock).not.toHaveBeenCalled()
    })
  })

  it('gives an id the same answer whether or not an owner address is configured', async () => {
    // Whether a request exists is a fact about the database. A deployment
    // setting may decide whether an alert can be sent; it may not decide what
    // an id means.
    const configured = await notifyOwnerOfAssistanceRequest(CONSULTATION_ID)
    delete process.env.OWNER_ALERT_EMAIL
    const unconfigured = await notifyOwnerOfAssistanceRequest(CONSULTATION_ID)

    expect(configured).toEqual({ ok: false, code: 'unknown_request' })
    expect(unconfigured).toEqual({ ok: false, code: 'unknown_request' })
  })
})

// ---------------------------------------------------------------------------
// Successful alert
// ---------------------------------------------------------------------------

describe('notifyOwnerOfAssistanceRequest — delivery', () => {
  it('alerts the configured owner and records sent only when the provider accepted it', async () => {
    sqlOneMock.mockResolvedValueOnce(claimed())

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    expect(outcome).toEqual({ ok: true, code: 'sent' })
    const [payload] = sendEmailMock.mock.calls[0] as [Record<string, string>]
    expect(payload.to).toBe('alerts@personalagents.com')
    expect(sqlMock).toHaveBeenCalledWith(
      expect.stringContaining("owner_alert_state = 'sent'"),
      expect.arrayContaining([REQUEST_ID, 'send-1']),
    )
  })

  it('carries only what a person needs to act, and never the visitor free text', async () => {
    sqlOneMock.mockResolvedValueOnce(claimed())

    await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    const [payload] = sendEmailMock.mock.calls[0] as [Record<string, string>]
    const body = `${payload.subject}\n${payload.text}`

    // Minimum necessary: which request, who to reply to, what they agreed to,
    // and where to open it.
    expect(body).toContain(REQUEST_ID)
    expect(body).toContain('visitor@example.com')
    expect(body).toContain('implementation-contact-2026-08')
    expect(body).toContain('https://personalagents.com/admin/requests/')

    // Never the notes: they are unbounded visitor-authored text that may hold
    // anything, and email is not where it belongs.
    expect(body).not.toContain('calendar')
    expect(body).not.toContain('4111')
    // Nor the session's answers, by way of the session id.
    expect(body).not.toContain(SESSION_ID)
  })

  it('makes each attempt its own idempotent send rather than one key forever', async () => {
    sqlOneMock.mockResolvedValueOnce(claimed(3))

    await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    const [payload] = sendEmailMock.mock.calls[0] as [Record<string, string>]
    expect(payload.dedupeKey).toBe(`owner_alert:${REQUEST_ID}:3`)
  })

  it('reports a provider dedupe as already sent rather than as a fresh notification', async () => {
    sqlOneMock.mockResolvedValueOnce(claimed())
    sendEmailMock.mockResolvedValue({ ok: true, code: 'deduped', emailSendId: 'send-1' })

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    expect(outcome).toEqual({ ok: true, code: 'already_sent' })
  })
})

// ---------------------------------------------------------------------------
// Provider failure
// ---------------------------------------------------------------------------

describe('notifyOwnerOfAssistanceRequest — provider failure', () => {
  it('persists the failure and its safe error instead of claiming a human was told', async () => {
    sqlOneMock.mockResolvedValueOnce(claimed())
    sendEmailMock.mockResolvedValue({
      ok: false,
      code: 'failed',
      emailSendId: 'send-1',
      error: 'connect ETIMEDOUT 203.0.113.9:443',
    })

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    expect(outcome).toEqual({ ok: false, code: 'provider_failed' })
    const failing = sqlMock.mock.calls.find(([text]) =>
      String(text).includes("owner_alert_state = 'failed'"),
    )
    expect(failing).toBeDefined()
    expect(failing?.[1]).toEqual(
      expect.arrayContaining([REQUEST_ID, expect.stringContaining('ETIMEDOUT')]),
    )
  })

  it('records an unconfigured provider as unconfigured, which is not the same as failed', async () => {
    sqlOneMock.mockResolvedValueOnce(claimed())
    sendEmailMock.mockResolvedValue({ ok: false, code: 'not_configured', emailSendId: 'send-1' })

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    expect(outcome).toEqual({ ok: false, code: 'not_configured' })
    expect(sqlMock).toHaveBeenCalledWith(
      expect.stringContaining("owner_alert_state = 'not_configured'"),
      expect.arrayContaining([REQUEST_ID]),
    )
  })

  it('never lets a provider or database problem escape to the caller', async () => {
    sqlOneMock.mockRejectedValueOnce(new Error('password authentication failed for user "app_user"'))

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    // The request itself is already committed; an alert problem may not undo it
    // or turn the visitor's submission into an error.
    expect(outcome).toEqual({ ok: false, code: 'error' })
  })
})

// ---------------------------------------------------------------------------
// Duplicate suppression, claiming, and bounds
// ---------------------------------------------------------------------------

describe('notifyOwnerOfAssistanceRequest — claiming', () => {
  /** The claim failed; this is the follow-up read that explains why. */
  function unclaimable(state: string, attempts = 1) {
    sqlOneMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ owner_alert_state: state, owner_alert_attempts: attempts })
  }

  it('claims atomically, so two concurrent attempts cannot both send', async () => {
    sqlOneMock.mockResolvedValueOnce(claimed())

    await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    const [text] = sqlOneMock.mock.calls[0] as [string, unknown[]]
    // One statement moves the row into an in-flight state and returns it. A
    // caller that reads the state and then writes it has a window between the
    // two in which another caller does the same.
    expect(text).toMatch(/^\s*UPDATE consultation_requests/)
    expect(text).toContain("owner_alert_state = 'sending'")
    expect(text).toContain('RETURNING')
    expect(text).toContain('owner_alert_state')
  })

  it('does not alert twice when the same visitor submits again', async () => {
    unclaimable('sent')

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    expect(outcome).toEqual({ ok: true, code: 'already_sent' })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('stands down while another attempt is genuinely in flight', async () => {
    unclaimable('sending')

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    expect(outcome).toEqual({ ok: false, code: 'in_flight' })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('stops retrying at a bound rather than mailing the owner forever', async () => {
    unclaimable('failed', MAX_OWNER_ALERT_ATTEMPTS)

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    expect(outcome).toEqual({ ok: false, code: 'attempts_exhausted' })
    expect(sendEmailMock).not.toHaveBeenCalled()

    const [text, params] = sqlOneMock.mock.calls[0] as [string, unknown[]]
    expect(text).toContain('owner_alert_attempts <')
    expect(params).toContain(MAX_OWNER_ALERT_ATTEMPTS)
  })

  it('says so plainly when the named request does not exist', async () => {
    // Neither the claim nor the follow-up read finds a row.
    sqlOneMock.mockResolvedValueOnce(null).mockResolvedValueOnce(null)

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    expect(outcome).toEqual({ ok: false, code: 'unknown_request' })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('refuses an id that is not an id without touching the database', async () => {
    const outcome = await notifyOwnerOfAssistanceRequest('not-a-uuid')

    expect(outcome).toEqual({ ok: false, code: 'unknown_request' })
    expect(sqlOneMock).not.toHaveBeenCalled()
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('only ever claims the assistance intent, never a voice consultation row', async () => {
    sqlOneMock.mockResolvedValueOnce(claimed())

    await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    const [text] = sqlOneMock.mock.calls[0] as [string, unknown[]]
    expect(text).toContain("intent = 'implementation_assistance'")
  })
})

// ---------------------------------------------------------------------------
// Writing down the outcome of THIS attempt
// ---------------------------------------------------------------------------

describe('notifyOwnerOfAssistanceRequest — terminal writes', () => {
  /** The terminal write this attempt made, whatever state it recorded. */
  function terminalWrite(state: string): [string, unknown[]] {
    const call = sqlMock.mock.calls.find(([text]) =>
      String(text).includes(`owner_alert_state = '${state}'`),
    )
    expect(call).toBeDefined()
    return call as [string, unknown[]]
  }

  it('records a send against the attempt that made it, not against whatever the row says now', async () => {
    sqlOneMock.mockResolvedValueOnce(claimed(4))

    await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    const [text, params] = terminalWrite('sent')
    // An attempt that stalls past the 300s lease, is superseded by a later
    // attempt that succeeds, and only then returns must not be able to write
    // over the newer attempt's outcome. Matching on the id alone lets it.
    expect(text).toContain("owner_alert_state = 'sending'")
    expect(text).toMatch(/owner_alert_attempts = \$\d/)
    expect(text).toContain("intent = 'implementation_assistance'")
    expect(params).toContain(4)
  })

  it('records a failure the same way, so a stale attempt cannot bury a newer one', async () => {
    sqlOneMock.mockResolvedValueOnce(claimed(2))
    sendEmailMock.mockResolvedValue({
      ok: false,
      code: 'failed',
      emailSendId: 'send-1',
      error: 'connect ETIMEDOUT 203.0.113.9:443',
    })

    await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    const [text, params] = terminalWrite('failed')
    expect(text).toContain("owner_alert_state = 'sending'")
    expect(text).toMatch(/owner_alert_attempts = \$\d/)
    expect(text).toContain("intent = 'implementation_assistance'")
    expect(params).toContain(2)
  })

  it('records an unconfigured provider against its own attempt too', async () => {
    sqlOneMock.mockResolvedValueOnce(claimed(3))
    sendEmailMock.mockResolvedValue({ ok: false, code: 'not_configured', emailSendId: 'send-1' })

    await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    const [text, params] = terminalWrite('not_configured')
    expect(text).toContain("owner_alert_state = 'sending'")
    expect(text).toContain("intent = 'implementation_assistance'")
    expect(params).toContain(3)
  })
})

// ---------------------------------------------------------------------------
// The operator queue
// ---------------------------------------------------------------------------

describe('reportQueueReadFailure', () => {
  it('tells the operator the queue is unreadable without repeating the driver', () => {
    const error = new Error(
      'connect ECONNREFUSED db-prod.internal:5432 — password authentication failed for user "app_user"',
    )

    const message = reportQueueReadFailure(error)

    // A driver error names hosts, databases and roles. The operator needs to
    // know the list is not empty-but-unread; they do not need the topology.
    expect(message).not.toContain('db-prod.internal')
    expect(message).not.toContain('app_user')
    expect(message).not.toContain('5432')
    expect(message).toContain('could not be read')
  })

  it('keeps the detail rather than discarding it, by logging it server-side', () => {
    const error = new Error('connect ECONNREFUSED db-prod.internal:5432')
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      reportQueueReadFailure(error)
      expect(logged).toHaveBeenCalledWith(expect.any(String), error)
    } finally {
      logged.mockRestore()
    }
  })
})

describe('listImplementationRequests', () => {
  it('reads the requests table itself, newest first, bounded', async () => {
    sqlMock.mockResolvedValueOnce([
      {
        id: REQUEST_ID,
        session_id: SESSION_ID,
        email: 'visitor@example.com',
        status: 'received',
        notes: 'Help with my calendar.',
        contact_consent_version: 'implementation-contact-2026-08',
        contact_consent_at: new Date('2026-08-06T10:00:00.000Z'),
        created_at: new Date('2026-08-06T10:00:00.000Z'),
        owner_alert_state: 'failed',
        owner_alert_attempts: 2,
        owner_alert_last_attempt_at: new Date('2026-08-06T10:05:00.000Z'),
        owner_alert_error: 'HTTP 503',
      },
    ])

    const rows = await listImplementationRequests(25)

    const [text, params] = sqlMock.mock.calls[0] as [string, unknown[]]
    expect(text).toContain('FROM consultation_requests')
    expect(text).toContain("intent = 'implementation_assistance'")
    expect(text).toContain('ORDER BY created_at DESC')
    expect(params).toContain(25)

    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: REQUEST_ID,
      email: 'visitor@example.com',
      ownerAlertState: 'failed',
      ownerAlertAttempts: 2,
      ownerAlertError: 'HTTP 503',
    })
  })

  it('lets a read failure surface, so the page can say the queue is unreadable', async () => {
    sqlMock.mockRejectedValueOnce(new Error('connection refused'))

    await expect(listImplementationRequests()).rejects.toThrow()
  })

  it('returns an empty list as an empty list, not as an error', async () => {
    sqlMock.mockResolvedValueOnce([])

    await expect(listImplementationRequests()).resolves.toEqual([])
  })
})
