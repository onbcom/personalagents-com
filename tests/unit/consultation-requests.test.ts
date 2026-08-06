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
 *   - "sent" is written only when Emailit said so, and never unwritten.
 *   - A second visitor submission does not produce a second alert.
 *   - A retry is bounded, claimed atomically, and cannot ride on another
 *     attempt's dedupe key.
 *   - The alert carries the minimum a person needs to act, and never the
 *     visitor's free-text notes.
 *
 * Most of the alerting tests run against a state machine rather than a mock that
 * returns a fixed row (see `seedTable`). The bugs this module actually produces
 * are statements that reach the right id through the wrong WHERE clause, and a
 * mock that answers every query identically cannot fail on one — the returned
 * value is not what is wrong, the mutated row is.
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
  OWNER_ALERT_LEASE_SECONDS,
  getImplementationRequest,
  listImplementationRequests,
  notifyOwnerOfAssistanceRequest,
  ownerAlertAttemptIsLive,
  type OwnerAlertOutcome,
  type OwnerAlertState,
} from '../../src/lib/consultations/requests'
import { ownerAlertEmail } from '../../src/lib/env'
import {
  alertLabel,
  alertNotice,
  needsAttention,
  reportQueueReadFailure,
  type AlertStatus,
} from '../../src/app/admin/requests/labels'

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')
const MIGRATION = readFileSync(path.join(REPO_ROOT, 'migrations/0015_owner_alerts.sql'), 'utf8')

const REQUEST_ID = '22222222-2222-4222-8222-222222222222'
const SESSION_ID = '11111111-1111-4111-8111-111111111111'
/** A voice consultation sharing `consultation_requests`, owed no alert, ever. */
const CONSULTATION_ID = '33333333-3333-4333-8333-333333333333'
/** Well-formed, and names nothing. */
const UNKNOWN_ID = '44444444-4444-4444-8444-444444444444'

beforeEach(() => {
  vi.resetAllMocks()
  // Only Date, and only so the lease window means the same thing in the module
  // as it does in the fake table below. A test whose 'live lease' becomes an
  // expired one because the wall clock moved past the fixture is not a test of
  // anything; timers and promises are left real so nothing else changes.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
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
  vi.useRealTimers()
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
// A stand-in that can actually fail: the table evaluates its own WHERE clauses
// ---------------------------------------------------------------------------

/**
 * A row as the database holds it, not as a caller hopes to receive it.
 *
 * The previous version of this file stood the database up as a mock returning a
 * fixed object, which meant a statement could reach the right id through
 * completely the wrong predicate and every assertion still passed: the value
 * coming back was never what was broken. The broken thing is the row that got
 * mutated. So this fake keeps real rows and evaluates each statement's own
 * `WHERE` — id, intent, alert state, the attempt bound, the exact-attempt guard
 * and the lease window — then applies its own `SET`. Delete a predicate from any
 * statement in the module and a test here fails, which is the only property that
 * makes these tests worth having.
 *
 * `id` is `$1` in every statement that names one, which is what makes reading
 * the parameter list this simply legitimate.
 */
type Row = Record<string, unknown>

/** Fixed clock. Lease arithmetic that drifts with the wall clock is not a test. */
const NOW = new Date('2026-08-06T12:00:00.000Z')
/** Inside the lease: an attempt that genuinely owns the row right now. */
const LIVE_LEASE = new Date(NOW.getTime() - 30_000)
/** Outside it: a process that died mid-send and must not deadlock the row. */
const EXPIRED_LEASE = new Date(NOW.getTime() - (OWNER_ALERT_LEASE_SECONDS + 60) * 1000)

function assistanceRow(overrides: Row = {}): Row {
  return {
    id: REQUEST_ID,
    intent: 'implementation_assistance',
    session_id: SESSION_ID,
    email: 'visitor@example.com',
    status: 'received',
    notes: 'Please help me connect my calendar; my account number is 4111 1111 1111 1111.',
    contact_consent_version: 'implementation-contact-2026-08',
    contact_consent_at: new Date('2026-08-06T10:00:00.000Z'),
    created_at: new Date('2026-08-06T10:00:00.000Z'),
    owner_alert_state: 'pending',
    owner_alert_attempts: 0,
    owner_alert_last_attempt_at: null,
    owner_alert_email_send_id: null,
    owner_alert_error: null,
    ...overrides,
  }
}

/** The other kind of row in this table: never owed an alert, by definition. */
function consultationRow(overrides: Row = {}): Row {
  return assistanceRow({
    id: CONSULTATION_ID,
    intent: 'consultation',
    session_id: null,
    notes: null,
    owner_alert_state: 'not_requested',
    ...overrides,
  })
}

/** Resolves a `$n` placeholder against the parameter list the statement was given. */
function valueOf(params: readonly unknown[], marker: string | undefined): unknown {
  return params[Number(marker) - 1]
}

function seedTable(...rows: Row[]) {
  const table = new Map(rows.map((row) => [String(row.id), { ...row }]))
  const writes: Array<{ id: string; before: Row; after: Row }> = []

  /** Everything between WHERE and RETURNING — the predicate, and only that. */
  function whereOf(text: string): string {
    return (text.split(/\bWHERE\b/i)[1] ?? '').split(/\bRETURNING\b/i)[0] ?? ''
  }

  /** Everything between SET and WHERE — the effect, and only that. */
  function setOf(text: string): string {
    return (text.split(/\bWHERE\b/i)[0] ?? '').split(/\bSET\b/i)[1] ?? ''
  }

  function matches(where: string, params: readonly unknown[], row: Row): boolean {
    if (
      /intent\s*=\s*'implementation_assistance'/.test(where) &&
      row.intent !== 'implementation_assistance'
    ) {
      return false
    }
    if (/owner_alert_state\s*<>\s*'sent'/.test(where) && row.owner_alert_state === 'sent') {
      return false
    }
    // `<>` never matches this, so the lease OR-group's `<> 'sending'` is not
    // mistaken for the terminal writes' `= 'sending'`.
    if (/owner_alert_state\s*=\s*'sending'/.test(where) && row.owner_alert_state !== 'sending') {
      return false
    }

    const bound = where.match(/owner_alert_attempts\s*<\s*\$(\d+)/)
    if (bound && !((row.owner_alert_attempts as number) < Number(valueOf(params, bound[1])))) {
      return false
    }

    const exact = where.match(/owner_alert_attempts\s*=\s*\$(\d+)/)
    if (exact && row.owner_alert_attempts !== Number(valueOf(params, exact[1]))) return false

    const lease = where.match(/make_interval\(secs => \$(\d+)::double precision\)/)
    if (lease && row.owner_alert_state === 'sending') {
      const last = row.owner_alert_last_attempt_at as Date | null
      const window = Number(valueOf(params, lease[1])) * 1000
      // A null timestamp reads as expired, exactly as the SQL's IS NULL branch does.
      if (last && last.getTime() >= NOW.getTime() - window) return false
    }
    return true
  }

  function apply(set: string, params: readonly unknown[], row: Row): void {
    const state = set.match(/owner_alert_state\s*=\s*'(\w+)'/)
    if (state?.[1]) row.owner_alert_state = state[1]

    if (/owner_alert_attempts\s*=\s*owner_alert_attempts\s*\+\s*1/.test(set)) {
      row.owner_alert_attempts = (row.owner_alert_attempts as number) + 1
    }
    if (/owner_alert_last_attempt_at\s*=\s*now\(\)/.test(set)) {
      row.owner_alert_last_attempt_at = NOW
    }
    if (/owner_alert_error\s*=\s*NULL/.test(set)) row.owner_alert_error = null

    const error = set.match(/owner_alert_error\s*=\s*\$(\d+)/)
    if (error) row.owner_alert_error = valueOf(params, error[1])

    const coalesced = set.match(/owner_alert_email_send_id\s*=\s*COALESCE\(\$(\d+),/)
    const direct = set.match(/owner_alert_email_send_id\s*=\s*\$(\d+)/)
    if (coalesced) {
      row.owner_alert_email_send_id =
        valueOf(params, coalesced[1]) ?? row.owner_alert_email_send_id
    } else if (direct) {
      row.owner_alert_email_send_id = valueOf(params, direct[1])
    }
  }

  function run(text: string, params: readonly unknown[] = []): Row[] {
    const row = table.get(String(params[0]))
    if (!row) return []
    if (!matches(whereOf(text), params, row)) return []
    if (/^\s*SELECT/i.test(text)) return [{ ...row }]

    const before = { ...row }
    apply(setOf(text), params, row)
    writes.push({ id: String(row.id), before, after: { ...row } })
    return [{ ...row }]
  }

  sqlMock.mockImplementation(async (text: string, params: readonly unknown[] = []) =>
    run(text, params),
  )
  sqlOneMock.mockImplementation(
    async (text: string, params: readonly unknown[] = []) => run(text, params)[0] ?? null,
  )

  return {
    /** The live row, so a test can supersede it mid-send the way a rival attempt does. */
    row: (id = REQUEST_ID) => table.get(id) as Row,
    writes,
  }
}

// ---------------------------------------------------------------------------
// No owner address configured — the row decides, not the deployment
// ---------------------------------------------------------------------------

/**
 * Every state a retry can land on when there is nowhere to send.
 *
 * `mutable` is the whole question. A deployment setting may decide whether an
 * alert can be SENT; it may not decide what a row means. So the not-configured
 * write is allowed to move exactly the states a claim could have moved, and
 * every other state answers from the row — which is what stops an operator on a
 * deployment whose `OWNER_ALERT_EMAIL` was removed from erasing the record that
 * a human was told.
 */
const NO_CONFIG_CASES: Array<{
  name: string
  row: Row
  outcome: OwnerAlertOutcome
  mutable: boolean
}> = [
  {
    name: 'a request nobody has announced yet',
    row: { owner_alert_state: 'pending', owner_alert_attempts: 0 },
    outcome: { ok: false, code: 'not_configured' },
    mutable: true,
  },
  {
    name: 'a request whose last attempt the provider refused',
    row: { owner_alert_state: 'failed', owner_alert_attempts: 2, owner_alert_error: 'HTTP 503' },
    outcome: { ok: false, code: 'not_configured' },
    mutable: true,
  },
  {
    name: 'a request already recorded as having nowhere to send',
    row: { owner_alert_state: 'not_configured', owner_alert_attempts: 1 },
    outcome: { ok: false, code: 'not_configured' },
    mutable: true,
  },
  {
    name: 'a request whose in-flight attempt has outlived its lease',
    row: {
      owner_alert_state: 'sending',
      owner_alert_attempts: 2,
      owner_alert_last_attempt_at: EXPIRED_LEASE,
    },
    outcome: { ok: false, code: 'not_configured' },
    mutable: true,
  },
  {
    name: 'a request a human has already been told about',
    row: {
      owner_alert_state: 'sent',
      owner_alert_attempts: 1,
      owner_alert_email_send_id: 'send-1',
    },
    outcome: { ok: true, code: 'already_sent' },
    mutable: false,
  },
  {
    name: 'a request whose attempt is genuinely in flight',
    row: {
      owner_alert_state: 'sending',
      owner_alert_attempts: 2,
      owner_alert_last_attempt_at: LIVE_LEASE,
    },
    outcome: { ok: false, code: 'in_flight' },
    mutable: false,
  },
  {
    name: 'a request that has spent every attempt it will ever get',
    row: {
      owner_alert_state: 'failed',
      owner_alert_attempts: MAX_OWNER_ALERT_ATTEMPTS,
      owner_alert_error: 'HTTP 503',
    },
    outcome: { ok: false, code: 'attempts_exhausted' },
    mutable: false,
  },
]

describe('notifyOwnerOfAssistanceRequest — no owner address configured', () => {
  beforeEach(() => {
    delete process.env.OWNER_ALERT_EMAIL
  })

  for (const testCase of NO_CONFIG_CASES) {
    it(`answers for ${testCase.name} from the row, and sends nothing`, async () => {
      const seed = seedTable(assistanceRow(testCase.row))

      const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

      expect(outcome).toEqual(testCase.outcome)
      expect(sendEmailMock).not.toHaveBeenCalled()

      if (testCase.mutable) {
        expect(seed.row().owner_alert_state).toBe('not_configured')
      } else {
        // Not "wrote something harmless" — wrote NOTHING. A statement that
        // reaches a terminal or in-flight row at all is the defect.
        expect(seed.writes).toEqual([])
      }
    })
  }

  it('never destroys the record that a human was told', async () => {
    const seed = seedTable(
      assistanceRow({
        owner_alert_state: 'sent',
        owner_alert_attempts: 1,
        owner_alert_email_send_id: 'send-1',
        owner_alert_last_attempt_at: EXPIRED_LEASE,
      }),
    )

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    // The queue reads this row to decide who still has nobody notified. Stamping
    // 'not_configured' over a confirmed delivery would re-flag a person who has
    // already been contacted, and tell the operator the opposite of the truth.
    expect(outcome).toEqual({ ok: true, code: 'already_sent' })
    expect(seed.row()).toMatchObject({
      owner_alert_state: 'sent',
      owner_alert_attempts: 1,
      owner_alert_email_send_id: 'send-1',
      owner_alert_last_attempt_at: EXPIRED_LEASE,
    })
  })

  it('does not disown an attempt that is genuinely in flight', async () => {
    const seed = seedTable(
      assistanceRow({
        owner_alert_state: 'sending',
        owner_alert_attempts: 2,
        owner_alert_last_attempt_at: LIVE_LEASE,
      }),
    )

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    // Every terminal write requires `owner_alert_state = 'sending'`. Moving the
    // row out from under a live attempt would discard whatever that attempt
    // returns — including a delivery the provider confirmed.
    expect(outcome).toEqual({ ok: false, code: 'in_flight' })
    expect(seed.writes).toEqual([])
  })

  it('does not burn an attempt, or stamp a time against an attempt never made', async () => {
    const seed = seedTable(
      assistanceRow({ owner_alert_state: 'pending', owner_alert_attempts: 1 }),
    )

    await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    // Consuming one of the five would mean fixing the configuration later left a
    // request that could no longer be alerted; a timestamp would put a time
    // against an event that did not happen.
    expect(seed.row()).toMatchObject({
      owner_alert_state: 'not_configured',
      owner_alert_attempts: 1,
      owner_alert_last_attempt_at: null,
    })
  })

  it('does not leave a previous attempt error contradicting the state it wrote', async () => {
    const seed = seedTable(
      assistanceRow({
        owner_alert_state: 'failed',
        owner_alert_attempts: 2,
        owner_alert_error: 'HTTP 503: upstream refused',
      }),
    )

    await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    // 'not_configured' did not produce that error. Leaving it makes the row say
    // two different things about the same alert.
    expect(seed.row()).toMatchObject({
      owner_alert_state: 'not_configured',
      owner_alert_error: null,
    })
  })

  it('gives the same answer configured or not, for every row a retry may not change', async () => {
    for (const testCase of NO_CONFIG_CASES.filter((c) => !c.mutable)) {
      process.env.OWNER_ALERT_EMAIL = 'alerts@personalagents.com'
      const withOwner = seedTable(assistanceRow(testCase.row))
      const configured = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

      delete process.env.OWNER_ALERT_EMAIL
      const withoutOwner = seedTable(assistanceRow(testCase.row))
      const unconfigured = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

      expect({ case: testCase.name, outcome: unconfigured }).toEqual({
        case: testCase.name,
        outcome: configured,
      })
      expect(withOwner.writes).toEqual([])
      expect(withoutOwner.writes).toEqual([])
    }
  })
})

// ---------------------------------------------------------------------------
// Which row an id names
// ---------------------------------------------------------------------------

describe('notifyOwnerOfAssistanceRequest — which row an id names', () => {
  describe('with no owner address configured', () => {
    beforeEach(() => {
      delete process.env.OWNER_ALERT_EMAIL
    })

    it('records the assistance request as having nowhere to send', async () => {
      seedTable(assistanceRow(), consultationRow())

      const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

      expect(outcome).toEqual({ ok: false, code: 'not_configured' })
    })

    it('will not stamp alert state on a voice consultation sharing the table', async () => {
      const seed = seedTable(assistanceRow(), consultationRow())

      const outcome = await notifyOwnerOfAssistanceRequest(CONSULTATION_ID)

      // 'not_requested' is that row saying it was never owed an alert. Nothing
      // here may overwrite that, and nothing here may imply the row is one of
      // the requests an operator is meant to work.
      expect(outcome).toEqual({ ok: false, code: 'unknown_request' })
      expect(seed.writes).toEqual([])
      expect(seed.row(CONSULTATION_ID).owner_alert_state).toBe('not_requested')
      expect(sendEmailMock).not.toHaveBeenCalled()
    })

    it('does not describe a request that does not exist as one still waiting', async () => {
      const seed = seedTable(assistanceRow(), consultationRow())

      const outcome = await notifyOwnerOfAssistanceRequest(UNKNOWN_ID)

      expect(outcome).toEqual({ ok: false, code: 'unknown_request' })
      expect(seed.writes).toEqual([])
    })
  })

  describe('with an owner address configured', () => {
    it('alerts about the assistance request', async () => {
      const seed = seedTable(assistanceRow(), consultationRow())

      const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

      expect(outcome).toEqual({ ok: true, code: 'sent' })
      expect(seed.row().owner_alert_state).toBe('sent')
    })

    it('says a voice consultation id names no assistance request', async () => {
      const seed = seedTable(assistanceRow(), consultationRow())

      const outcome = await notifyOwnerOfAssistanceRequest(CONSULTATION_ID)

      expect(outcome).toEqual({ ok: false, code: 'unknown_request' })
      expect(seed.writes).toEqual([])
      expect(sendEmailMock).not.toHaveBeenCalled()
    })
  })

  it('gives a foreign id the same answer whether or not an owner address is configured', async () => {
    // Whether a request exists is a fact about the database. A deployment
    // setting may decide whether an alert can be sent; it may not decide what
    // an id means.
    seedTable(assistanceRow(), consultationRow())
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
    const seed = seedTable(assistanceRow({ owner_alert_attempts: 0 }))

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    expect(outcome).toEqual({ ok: true, code: 'sent' })
    const [payload] = sendEmailMock.mock.calls[0] as [Record<string, string>]
    expect(payload.to).toBe('alerts@personalagents.com')
    expect(seed.row()).toMatchObject({
      owner_alert_state: 'sent',
      owner_alert_attempts: 1,
      owner_alert_email_send_id: 'send-1',
      owner_alert_error: null,
    })
  })

  it('carries only what a person needs to act, and never the visitor free text', async () => {
    seedTable(assistanceRow())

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
    seedTable(assistanceRow({ owner_alert_state: 'failed', owner_alert_attempts: 2 }))

    await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    const [payload] = sendEmailMock.mock.calls[0] as [Record<string, string>]
    expect(payload.dedupeKey).toBe(`owner_alert:${REQUEST_ID}:3`)
  })

  it('reports a provider dedupe as already sent rather than as a fresh notification', async () => {
    const seed = seedTable(assistanceRow())
    sendEmailMock.mockResolvedValue({ ok: true, code: 'deduped', emailSendId: 'send-1' })

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    expect(outcome).toEqual({ ok: true, code: 'already_sent' })
    expect(seed.row().owner_alert_state).toBe('sent')
  })
})

// ---------------------------------------------------------------------------
// Provider failure
// ---------------------------------------------------------------------------

describe('notifyOwnerOfAssistanceRequest — provider failure', () => {
  it('persists the failure and its safe error instead of claiming a human was told', async () => {
    const seed = seedTable(assistanceRow())
    sendEmailMock.mockResolvedValue({
      ok: false,
      code: 'failed',
      emailSendId: 'send-1',
      error: 'connect ETIMEDOUT 203.0.113.9:443',
    })

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    expect(outcome).toEqual({ ok: false, code: 'provider_failed' })
    expect(seed.row()).toMatchObject({
      owner_alert_state: 'failed',
      owner_alert_error: expect.stringContaining('ETIMEDOUT'),
    })
  })

  it('records an unconfigured provider as unconfigured, which is not the same as failed', async () => {
    const seed = seedTable(assistanceRow())
    sendEmailMock.mockResolvedValue({ ok: false, code: 'not_configured', emailSendId: 'send-1' })

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    expect(outcome).toEqual({ ok: false, code: 'not_configured' })
    expect(seed.row().owner_alert_state).toBe('not_configured')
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
  it('claims atomically, so two concurrent attempts cannot both send', async () => {
    seedTable(assistanceRow())

    await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    const [text] = sqlOneMock.mock.calls[0] as [string, unknown[]]
    // One statement moves the row into an in-flight state and returns it. A
    // caller that reads the state and then writes it has a window between the
    // two in which another caller does the same.
    expect(text).toMatch(/^\s*UPDATE consultation_requests/)
    expect(text).toContain("owner_alert_state = 'sending'")
    expect(text).toContain('RETURNING')
  })

  it('does not alert twice when the same visitor submits again', async () => {
    const seed = seedTable(
      assistanceRow({
        owner_alert_state: 'sent',
        owner_alert_attempts: 1,
        owner_alert_email_send_id: 'send-1',
      }),
    )

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    expect(outcome).toEqual({ ok: true, code: 'already_sent' })
    expect(sendEmailMock).not.toHaveBeenCalled()
    expect(seed.writes).toEqual([])
  })

  it('stands down while another attempt is genuinely in flight', async () => {
    seedTable(
      assistanceRow({
        owner_alert_state: 'sending',
        owner_alert_attempts: 1,
        owner_alert_last_attempt_at: LIVE_LEASE,
      }),
    )

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    expect(outcome).toEqual({ ok: false, code: 'in_flight' })
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  it('takes over an attempt whose lease has expired rather than deadlocking', async () => {
    const seed = seedTable(
      assistanceRow({
        owner_alert_state: 'sending',
        owner_alert_attempts: 1,
        owner_alert_last_attempt_at: EXPIRED_LEASE,
      }),
    )

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    // A serverless invocation killed between claiming and sending would
    // otherwise leave the row in-flight forever and the owner never told.
    expect(outcome).toEqual({ ok: true, code: 'sent' })
    expect(seed.row().owner_alert_attempts).toBe(2)
  })

  /**
   * The row nothing can rescue, told the truth about.
   *
   * This is the intersection the lease and the bound make between them, and the
   * only combination where a request is permanently stuck: an invocation killed
   * between the claim and the send leaves 'sending', the lease expires, and at
   * the bound `CLAIMABLE_ROW` will never hand the row out again. Answering
   * 'sending' from the state column put an `in_flight` in front of that forever
   * — "reload in a moment to see how it ended" about an attempt that ended long
   * ago, while the detail screen for the same row said every attempt had been
   * used. Nothing sweeps this table, so the only thing that could have saved the
   * visitor was an operator being told the truth about the row.
   */
  it('does not call a dead attempt in flight once the lease and the attempts are both gone', async () => {
    const seed = seedTable(
      assistanceRow({
        owner_alert_state: 'sending',
        owner_alert_attempts: MAX_OWNER_ALERT_ATTEMPTS,
        owner_alert_last_attempt_at: EXPIRED_LEASE,
      }),
    )

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    expect(outcome).toEqual({ ok: false, code: 'attempts_exhausted' })
    expect(sendEmailMock).not.toHaveBeenCalled()
    expect(seed.writes).toEqual([])
  })

  it('says the same thing on every retry of that row, rather than promising an outcome', async () => {
    const seed = seedTable(
      assistanceRow({
        owner_alert_state: 'sending',
        owner_alert_attempts: MAX_OWNER_ALERT_ATTEMPTS,
        owner_alert_last_attempt_at: EXPIRED_LEASE,
      }),
    )

    const outcomes = [
      await notifyOwnerOfAssistanceRequest(REQUEST_ID),
      await notifyOwnerOfAssistanceRequest(REQUEST_ID),
      await notifyOwnerOfAssistanceRequest(REQUEST_ID),
    ]

    // Not "eventually settles" — it never moves. The operator has to be told to
    // contact the visitor themselves, and told that on the first click.
    expect(outcomes).toEqual([
      { ok: false, code: 'attempts_exhausted' },
      { ok: false, code: 'attempts_exhausted' },
      { ok: false, code: 'attempts_exhausted' },
    ])
    expect(sendEmailMock).not.toHaveBeenCalled()
    expect(seed.writes).toEqual([])
  })

  it('still stands down for an attempt at the bound that genuinely holds its lease', async () => {
    const seed = seedTable(
      assistanceRow({
        owner_alert_state: 'sending',
        owner_alert_attempts: MAX_OWNER_ALERT_ATTEMPTS,
        owner_alert_last_attempt_at: LIVE_LEASE,
      }),
    )

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    // Answering the bound before liveness would be the same defect mirrored:
    // telling an operator nothing will be retried while the fifth attempt is
    // still out, and inviting them to give up on a send that may yet land.
    expect(outcome).toEqual({ ok: false, code: 'in_flight' })
    expect(sendEmailMock).not.toHaveBeenCalled()
    expect(seed.writes).toEqual([])
  })

  it('stops retrying at a bound rather than mailing the owner forever', async () => {
    seedTable(
      assistanceRow({
        owner_alert_state: 'failed',
        owner_alert_attempts: MAX_OWNER_ALERT_ATTEMPTS,
      }),
    )

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    expect(outcome).toEqual({ ok: false, code: 'attempts_exhausted' })
    expect(sendEmailMock).not.toHaveBeenCalled()

    const [text, params] = sqlOneMock.mock.calls[0] as [string, unknown[]]
    expect(text).toContain('owner_alert_attempts <')
    expect(params).toContain(MAX_OWNER_ALERT_ATTEMPTS)
  })

  it('says so plainly when the named request does not exist', async () => {
    seedTable(consultationRow())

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
    seedTable(assistanceRow())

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
    const call = sqlOneMock.mock.calls.find(([text]) =>
      String(text).includes(`SET owner_alert_state = '${state}'`),
    )
    expect(call).toBeDefined()
    return call as [string, unknown[]]
  }

  it('records a send against the attempt that made it, not against whatever the row says now', async () => {
    seedTable(assistanceRow({ owner_alert_state: 'failed', owner_alert_attempts: 3 }))

    await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    const [text, params] = terminalWrite('sent')
    // An attempt that stalls past the lease, is superseded by a later attempt
    // that succeeds, and only then returns must not be able to write over the
    // newer attempt's outcome. Matching on the id alone lets it.
    expect(text).toContain("owner_alert_state = 'sending'")
    expect(text).toMatch(/owner_alert_attempts = \$\d/)
    expect(text).toContain("intent = 'implementation_assistance'")
    expect(params).toContain(4)
  })

  it('records a failure the same way, so a stale attempt cannot bury a newer one', async () => {
    seedTable(assistanceRow({ owner_alert_state: 'failed', owner_alert_attempts: 1 }))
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
    seedTable(assistanceRow({ owner_alert_state: 'failed', owner_alert_attempts: 2 }))
    sendEmailMock.mockResolvedValue({ ok: false, code: 'not_configured', emailSendId: 'send-1' })

    await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    const [text, params] = terminalWrite('not_configured')
    expect(text).toContain("owner_alert_state = 'sending'")
    expect(text).toContain("intent = 'implementation_assistance'")
    expect(params).toContain(3)
  })
})

// ---------------------------------------------------------------------------
// An outcome that arrives after its attempt lost the lease
// ---------------------------------------------------------------------------

/**
 * The guard above decides which attempt owns a write. These decide what happens
 * to the write that loses.
 *
 * `supersede` is the race made deterministic: it mutates the row while the send
 * is out, which is exactly the window a rival attempt takes it in. What comes
 * back has to be reconciled against the row rather than asserted over it — and
 * the direction is not symmetric. A delivery the provider CONFIRMED is a fact
 * about the world and must reach the row even late; a failure that lost its
 * lease has nothing to add, because the row already holds a newer answer.
 */
describe('notifyOwnerOfAssistanceRequest — an outcome that lost its lease', () => {
  function supersede(row: Row, next: Row, result: Record<string, unknown>) {
    sendEmailMock.mockImplementation(async () => {
      Object.assign(row, next)
      return result
    })
  }

  const CONFIRMED = { ok: true, code: 'sent', emailSendId: 'send-mine', providerMessageId: 'p-1' }
  const REFUSED = {
    ok: false,
    code: 'failed',
    emailSendId: 'send-mine',
    error: 'connect ETIMEDOUT 203.0.113.9:443',
  }

  it('lets a confirmed delivery promote a row a newer attempt had left failed', async () => {
    const seed = seedTable(assistanceRow({ owner_alert_state: 'pending', owner_alert_attempts: 2 }))
    supersede(
      seed.row(),
      {
        owner_alert_state: 'failed',
        owner_alert_attempts: 4,
        owner_alert_error: 'HTTP 503: upstream refused',
        owner_alert_email_send_id: 'send-newer',
      },
      CONFIRMED,
    )

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    // The email went out. A row that goes on saying nobody was told — and a
    // queue that goes on counting this person as unannounced — is the untrue
    // record this module exists to prevent, pointed the other way.
    expect(outcome).toEqual({ ok: true, code: 'sent' })
    expect(seed.row()).toMatchObject({
      owner_alert_state: 'sent',
      // Attempts consumed is a fact about the row, not about this attempt.
      owner_alert_attempts: 4,
      // The error belonged to an outcome that is no longer the row's.
      owner_alert_error: null,
      // The id that names the send which actually succeeded.
      owner_alert_email_send_id: 'send-mine',
    })
  })

  it('does not send twice or rewrite the record when the row already reads sent', async () => {
    const seed = seedTable(assistanceRow({ owner_alert_state: 'pending', owner_alert_attempts: 0 }))
    supersede(
      seed.row(),
      {
        owner_alert_state: 'sent',
        owner_alert_attempts: 2,
        owner_alert_email_send_id: 'send-first',
      },
      CONFIRMED,
    )

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    expect(outcome).toEqual({ ok: true, code: 'already_sent' })
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
    expect(seed.row()).toMatchObject({
      owner_alert_state: 'sent',
      owner_alert_attempts: 2,
      owner_alert_email_send_id: 'send-first',
    })
  })

  it('will not let a late failure demote a delivery the provider confirmed', async () => {
    const seed = seedTable(assistanceRow({ owner_alert_state: 'pending', owner_alert_attempts: 0 }))
    supersede(
      seed.row(),
      {
        owner_alert_state: 'sent',
        owner_alert_attempts: 3,
        owner_alert_email_send_id: 'send-first',
      },
      REFUSED,
    )

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    // This is the write that closes the reconciliation loop: once a row reads
    // 'sent', every guarded terminal write requires 'sending' and matches
    // nothing, so a stale failure cannot undo it.
    expect(outcome).toEqual({ ok: true, code: 'already_sent' })
    expect(seed.row()).toMatchObject({
      owner_alert_state: 'sent',
      owner_alert_email_send_id: 'send-first',
      owner_alert_error: null,
    })
  })

  it('will not let a late unconfigured-provider outcome demote a confirmed delivery either', async () => {
    const seed = seedTable(assistanceRow({ owner_alert_state: 'pending', owner_alert_attempts: 0 }))
    supersede(
      seed.row(),
      {
        owner_alert_state: 'sent',
        owner_alert_attempts: 2,
        owner_alert_email_send_id: 'send-first',
      },
      { ok: false, code: 'not_configured', emailSendId: null },
    )

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    expect(outcome).toEqual({ ok: true, code: 'already_sent' })
    expect(seed.row().owner_alert_state).toBe('sent')
  })

  it('reports the newer attempt rather than its own when a fresher send is in flight', async () => {
    const seed = seedTable(assistanceRow({ owner_alert_state: 'pending', owner_alert_attempts: 0 }))
    supersede(
      seed.row(),
      {
        owner_alert_state: 'sending',
        owner_alert_attempts: 3,
        owner_alert_last_attempt_at: LIVE_LEASE,
      },
      REFUSED,
    )

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    // Saying 'provider_failed' would describe a dead attempt as the row's
    // current story while a live one is still running.
    expect(outcome).toEqual({ ok: false, code: 'in_flight' })
    expect(seed.row()).toMatchObject({
      owner_alert_state: 'sending',
      owner_alert_attempts: 3,
      owner_alert_error: null,
    })
  })

  it('reports the newer failure rather than its own when the row was already left failed', async () => {
    const seed = seedTable(assistanceRow({ owner_alert_state: 'pending', owner_alert_attempts: 0 }))
    supersede(
      seed.row(),
      {
        owner_alert_state: 'failed',
        owner_alert_attempts: 3,
        owner_alert_error: 'HTTP 503: upstream refused',
      },
      REFUSED,
    )

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    expect(outcome).toEqual({ ok: false, code: 'provider_failed' })
    // The newer attempt's error stands; this one's does not overwrite it.
    expect(seed.row().owner_alert_error).toBe('HTTP 503: upstream refused')
  })

  it('says the request is unknown if the row went away under it', async () => {
    const seed = seedTable(assistanceRow({ owner_alert_state: 'pending', owner_alert_attempts: 0 }))
    supersede(seed.row(), { intent: 'consultation' }, CONFIRMED)

    const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)

    expect(outcome).toEqual({ ok: false, code: 'unknown_request' })
  })
})

// ---------------------------------------------------------------------------
// What the detail screen is allowed to offer
// ---------------------------------------------------------------------------

/**
 * The retry button is not a neutral thing to render.
 *
 * It is the page telling an operator that retrying is a reasonable next move,
 * and the queue's banner instructs exactly that when no owner address is set.
 * For a request a human has already been told about, and for one whose attempt
 * is running right now, it is not reasonable — the best possible outcome is
 * "it was already sent" or "this one stood down". The page gates on this
 * predicate, which is the lease rule the SQL uses rather than a second copy of
 * it that can drift.
 */
describe('ownerAlertAttemptIsLive', () => {
  it('is true only while an attempt still holds its lease', () => {
    expect(ownerAlertAttemptIsLive('sending', LIVE_LEASE, NOW)).toBe(true)
  })

  it('is false once the lease has expired, so a dead attempt does not strand the row', () => {
    expect(ownerAlertAttemptIsLive('sending', EXPIRED_LEASE, NOW)).toBe(false)
  })

  it('is false for a claim that left no time behind, matching the SQL IS NULL branch', () => {
    expect(ownerAlertAttemptIsLive('sending', null, NOW)).toBe(false)
  })

  it('is false for every state that is not an attempt in progress', () => {
    for (const state of ['not_requested', 'pending', 'sent', 'failed', 'not_configured'] as const) {
      expect(ownerAlertAttemptIsLive(state, LIVE_LEASE, NOW)).toBe(false)
    }
  })
})

// ---------------------------------------------------------------------------
// What the operator surfaces say about a row — and whether they agree
// ---------------------------------------------------------------------------

/** The three fields every operator answer is derived from. */
function alertStatusOf(row: Row): AlertStatus {
  return {
    ownerAlertState: row.owner_alert_state as OwnerAlertState,
    ownerAlertAttempts: row.owner_alert_attempts as number,
    ownerAlertLastAttemptAt: row.owner_alert_last_attempt_at as Date | null,
  }
}

/**
 * `needsAttention` is the predicate that decides whether a waiting visitor is
 * seen by a human at all.
 *
 * There is no sweeper for this table: `notifyOwnerOfAssistanceRequest` is called
 * at submission and by an operator's click, and the only thing that prompts the
 * click is this queue's red flag and its "N with nobody notified" count. Both
 * are this function. A state missing from it is not a cosmetic omission, it is a
 * person nobody is ever told about — which is why the list is asserted here
 * rather than left to review.
 */
describe('needsAttention', () => {
  it('flags every state where somebody is waiting and no human was told', () => {
    for (const state of ['pending', 'failed', 'not_configured'] as const) {
      expect(
        needsAttention({
          ownerAlertState: state,
          ownerAlertAttempts: 1,
          ownerAlertLastAttemptAt: null,
        }),
      ).toBe(true)
    }
  })

  it('flags a claim that outlived its lease, which announced nothing and is doing nothing', () => {
    const stalled = {
      ownerAlertState: 'sending' as const,
      ownerAlertAttempts: 2,
      ownerAlertLastAttemptAt: EXPIRED_LEASE,
    }
    expect(needsAttention(stalled, NOW)).toBe(true)
    // And at the bound, where it is not merely unseen but unrecoverable.
    expect(needsAttention({ ...stalled, ownerAlertAttempts: MAX_OWNER_ALERT_ATTEMPTS }, NOW)).toBe(
      true,
    )
  })

  it('flags a claim that left no timestamp behind, matching the SQL IS NULL branch', () => {
    expect(
      needsAttention(
        { ownerAlertState: 'sending', ownerAlertAttempts: 1, ownerAlertLastAttemptAt: null },
        NOW,
      ),
    ).toBe(true)
  })

  it('does not flag an attempt that is genuinely running, or a request already announced', () => {
    expect(
      needsAttention(
        { ownerAlertState: 'sending', ownerAlertAttempts: 2, ownerAlertLastAttemptAt: LIVE_LEASE },
        NOW,
      ),
    ).toBe(false)
    expect(
      needsAttention({
        ownerAlertState: 'sent',
        ownerAlertAttempts: 1,
        ownerAlertLastAttemptAt: EXPIRED_LEASE,
      }),
    ).toBe(false)
  })
})

describe('alertLabel', () => {
  it('says "sending" only while something is actually being sent', () => {
    expect(
      alertLabel(
        { ownerAlertState: 'sending', ownerAlertAttempts: 2, ownerAlertLastAttemptAt: LIVE_LEASE },
        NOW,
      ),
    ).toBe('Sending now')
  })

  it('does not describe a dead claim as an alert in progress', () => {
    for (const attempts of [2, MAX_OWNER_ALERT_ATTEMPTS]) {
      const label = alertLabel(
        {
          ownerAlertState: 'sending',
          ownerAlertAttempts: attempts,
          ownerAlertLastAttemptAt: EXPIRED_LEASE,
        },
        NOW,
      )
      // The queue is one line per request, so this string is the entire account
      // an operator gets of whether anybody knows this person is waiting.
      expect(label).not.toBe('Sending now')
      expect(label).toContain('nobody was told')
    }
  })

  it('states the fact an operator needs for every other state', () => {
    const label = (state: OwnerAlertState) =>
      alertLabel({ ownerAlertState: state, ownerAlertAttempts: 1, ownerAlertLastAttemptAt: null })

    expect(label('sent')).toBe('Owner alerted')
    expect(label('pending')).toBe('Not yet announced')
    expect(label('failed')).toContain('nobody was told')
    expect(label('not_configured')).toContain('nobody was told')
  })
})

/**
 * One row, three surfaces, one story.
 *
 * The queue's flag, the detail screen's notice, and the code the retry action
 * returns are each derived from the same row independently, and when they
 * disagreed they disagreed about exactly this: an expired 'sending' row at the
 * attempt bound, which the page called exhausted, the action called in flight,
 * and the queue called "Sending now" and did not count as waiting. Deriving them
 * separately is reasonable; leaving nothing that pins them together is not.
 *
 * `owner_alert_state = 'not_requested'` is absent on purpose: it belongs to the
 * voice-consultation rows sharing this table, which `listImplementationRequests`
 * filters out and this surface never renders.
 */
const SURFACE_CASES: Array<{
  name: string
  row: Row
  notice: ReturnType<typeof alertNotice>
  flagged: boolean
  code: OwnerAlertOutcome['code']
}> = [
  {
    name: 'a request a human has been told about',
    row: { owner_alert_state: 'sent', owner_alert_attempts: 1 },
    notice: 'announced',
    flagged: false,
    code: 'already_sent',
  },
  {
    name: 'an attempt genuinely in flight',
    row: {
      owner_alert_state: 'sending',
      owner_alert_attempts: 2,
      owner_alert_last_attempt_at: LIVE_LEASE,
    },
    notice: 'in_flight',
    flagged: false,
    code: 'in_flight',
  },
  {
    name: 'a claim killed mid-send, with attempts still left',
    row: {
      owner_alert_state: 'sending',
      owner_alert_attempts: 2,
      owner_alert_last_attempt_at: EXPIRED_LEASE,
    },
    // Recoverable, and now actually surfaced — previously it was claimable in
    // principle and invisible in practice, so no operator ever clicked.
    notice: 'retry',
    flagged: true,
    code: 'sent',
  },
  {
    name: 'a claim killed mid-send at the attempt bound',
    row: {
      owner_alert_state: 'sending',
      owner_alert_attempts: MAX_OWNER_ALERT_ATTEMPTS,
      owner_alert_last_attempt_at: EXPIRED_LEASE,
    },
    notice: 'exhausted',
    flagged: true,
    code: 'attempts_exhausted',
  },
  {
    name: 'a request nobody has announced yet',
    row: { owner_alert_state: 'pending', owner_alert_attempts: 0 },
    notice: 'retry',
    flagged: true,
    code: 'sent',
  },
  {
    name: 'a request the provider refused, with attempts left',
    row: { owner_alert_state: 'failed', owner_alert_attempts: 2 },
    notice: 'retry',
    flagged: true,
    code: 'sent',
  },
  {
    name: 'a request the provider refused for the last time',
    row: { owner_alert_state: 'failed', owner_alert_attempts: MAX_OWNER_ALERT_ATTEMPTS },
    notice: 'exhausted',
    flagged: true,
    code: 'attempts_exhausted',
  },
  {
    name: 'a request with nowhere to send',
    row: { owner_alert_state: 'not_configured', owner_alert_attempts: 1 },
    notice: 'retry',
    flagged: true,
    code: 'sent',
  },
]

describe('the queue, the detail screen and the retry action about one row', () => {
  for (const testCase of SURFACE_CASES) {
    it(`tell the same story about ${testCase.name}`, async () => {
      const seeded = assistanceRow(testCase.row)
      const status = alertStatusOf(seeded)

      expect(alertNotice(status, NOW)).toBe(testCase.notice)
      expect(needsAttention(status, NOW)).toBe(testCase.flagged)

      seedTable(seeded)
      const outcome = await notifyOwnerOfAssistanceRequest(REQUEST_ID)
      expect(outcome.code).toBe(testCase.code)
    })
  }

  it('offers a retry exactly where a retry would do something, and flags exactly where nobody was told', () => {
    for (const testCase of SURFACE_CASES) {
      const status = alertStatusOf(assistanceRow(testCase.row))
      const notice = alertNotice(status, NOW)

      // The detail screen renders the retry form only for 'retry'. A row it
      // flags red and then refuses to act on, or one it offers a button for
      // while saying nobody needs to look, is the contradiction this pins.
      expect({ case: testCase.name, flagged: needsAttention(status, NOW) }).toEqual({
        case: testCase.name,
        flagged: notice === 'retry' || notice === 'exhausted',
      })
    }
  })

  it('never labels a row "Sending now" while telling the operator it will not be retried', () => {
    for (const testCase of SURFACE_CASES) {
      const status = alertStatusOf(assistanceRow(testCase.row))
      if (alertLabel(status, NOW) === 'Sending now') {
        expect({ case: testCase.name, notice: alertNotice(status, NOW) }).toEqual({
          case: testCase.name,
          notice: 'in_flight',
        })
      }
    }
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

describe('getImplementationRequest', () => {
  it('refuses an id that is not an id without querying at all', async () => {
    await expect(getImplementationRequest('not-a-uuid')).resolves.toBeNull()
    await expect(getImplementationRequest("' OR 1=1 --")).resolves.toBeNull()
    await expect(getImplementationRequest(`${REQUEST_ID}x`)).resolves.toBeNull()
    expect(sqlOneMock).not.toHaveBeenCalled()
  })

  it('will not hand back a voice consultation that happens to share the table', async () => {
    seedTable(assistanceRow(), consultationRow())

    await expect(getImplementationRequest(CONSULTATION_ID)).resolves.toBeNull()
  })

  it('returns null for a well-formed id that names nothing', async () => {
    seedTable(assistanceRow())

    await expect(getImplementationRequest(UNKNOWN_ID)).resolves.toBeNull()
  })

  it('maps the row the detail screen renders, alert state included', async () => {
    seedTable(
      assistanceRow({
        owner_alert_state: 'failed',
        owner_alert_attempts: 2,
        owner_alert_last_attempt_at: LIVE_LEASE,
        owner_alert_error: 'HTTP 503',
      }),
    )

    const request = await getImplementationRequest(REQUEST_ID)

    expect(request).toMatchObject({
      id: REQUEST_ID,
      email: 'visitor@example.com',
      sessionId: SESSION_ID,
      contactConsentVersion: 'implementation-contact-2026-08',
      ownerAlertState: 'failed',
      ownerAlertAttempts: 2,
      ownerAlertError: 'HTTP 503',
    })
  })

  it('lets a read failure surface rather than reporting the request as absent', async () => {
    sqlOneMock.mockRejectedValueOnce(new Error('connection refused'))

    // An unreadable row and a missing row render very differently — one is a
    // 404 for a person who is waiting.
    await expect(getImplementationRequest(REQUEST_ID)).rejects.toThrow()
  })
})
