/**
 * Deep Research processing tests.
 *
 * Processing is the step between "an operator submitted a report" and "a person
 * has findings to read". It leases the report's job, retrieves the stored text,
 * captures a snapshot behind every cited URL, builds the packet, and later takes
 * back a structured result. Nothing it does approves or publishes anything, and
 * several of the assertions below exist only to keep it that way.
 *
 * What is asserted here, and why each one is worth a test:
 *
 *   1. **The lease is one atomic statement.** Two workers polling at the same
 *      instant must not both get the same report. A read-then-write lease looks
 *      correct in every test that runs one worker, so the shape of the statement
 *      is asserted directly.
 *   2. **The retrieved bytes are digested, and a second preparation must agree
 *      with the first.** A report whose stored object changed between
 *      preparations is not a report anyone should extract claims from.
 *   3. **A finding is only acceptable if a snapshot stands behind its URL.**
 *      This is "no unsupported public statement, ever" at the only point where
 *      it is cheap to enforce — before the finding becomes a claim.
 *   4. **Ingestion is one transaction and one path.** The result row and the
 *      report/job transition commit together, `submitJobResult` is never called
 *      (it opens its own transaction, so using it here would split the write),
 *      and a re-submitted payload is recognised by its digest rather than
 *      inserted twice.
 *   5. **Nothing is accepted for publication.** Every ingestion, successful or
 *      not, writes `accepted = false`. Only an operator flips that, elsewhere.
 *
 * The database, storage, and capture are mocked. A green run here is not
 * evidence that live Neon or R2 work — that remains a named acceptance blocker.
 */
import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { sqlMock, sqlOneMock, transactionMock, clientQuery } = vi.hoisted(() => {
  const clientQuery = vi.fn()
  return {
    sqlMock: vi.fn(),
    sqlOneMock: vi.fn(),
    clientQuery,
    transactionMock: vi.fn(async (fn: (c: unknown) => Promise<unknown>) =>
      fn({ query: clientQuery }),
    ),
  }
})
vi.mock('../../src/lib/db', () => ({
  sql: sqlMock,
  sqlOne: sqlOneMock,
  transaction: transactionMock,
}))

const { getObjectMock } = vi.hoisted(() => ({ getObjectMock: vi.fn() }))
vi.mock('../../src/lib/storage', () => ({
  getReportStorage: () => ({ getObject: getObjectMock }),
}))

const { captureSourceMock } = vi.hoisted(() => ({ captureSourceMock: vi.fn() }))
vi.mock('../../src/lib/evidence/capture', async () => {
  const actual = await vi.importActual<typeof import('../../src/lib/evidence/capture')>(
    '../../src/lib/evidence/capture',
  )
  return { ...actual, captureSource: captureSourceMock }
})

const { submitJobResultMock } = vi.hoisted(() => ({ submitJobResultMock: vi.fn() }))
vi.mock('../../src/lib/model-runtime/queue', () => ({
  submitJobResult: submitJobResultMock,
}))

import {
  MAX_CAPTURES_PER_REPORT,
  PACKET_MAX_AGE_MS,
  ProcessingError,
  RESEARCH_SUBMISSION_VERSION,
  buildSubmissionTemplate,
  ingestResearchResult,
  leaseReportForProcessing,
  prepareReportPacket,
} from '../../src/lib/research/processing'
import { RESEARCH_PACKET_VERSION, packetDigest } from '../../src/lib/research/packet'
import { RESULT_SCHEMA_VERSION } from '../../src/lib/model-runtime/schemas'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const JOB_ID = '11111111-1111-4111-8111-111111111111'
const REPORT_ID = '22222222-2222-4222-8222-222222222222'
const PLATFORM_ID = '33333333-3333-4333-8333-333333333333'
const SOURCE_ID = '44444444-4444-4444-8444-444444444444'
const RUN_ID = '55555555-5555-4555-8555-555555555555'
const RESULT_ID = '66666666-6666-4666-8666-666666666666'
const ACTOR_ID = '77777777-7777-4777-8777-777777777777'

const REPORT_TEXT = 'The Pro plan costs 20 USD per month. https://example.com/pricing'
const REPORT_BYTES = Buffer.from(REPORT_TEXT, 'utf8')
const NORMALIZED_SHA = createHash('sha256').update(REPORT_BYTES).digest('hex')

const LEASED = {
  jobId: JOB_ID,
  reportId: REPORT_ID,
  attempt: 1,
  maxAttempts: 3,
  leaseExpiresAt: new Date('2026-08-05T20:00:00.000Z'),
  platformId: PLATFORM_ID,
  platformSlug: 'example-agent',
  platformName: 'Example Agent',
  platformHomepageUrl: 'https://example.com/',
  researchRunId: RUN_ID,
  promptVersion: 'deep-research-platform/1',
  reportDate: '2026-08-05',
  processingMode: 'hermes_job' as const,
  normalizedStorageKey: 'reports/2026/08/abc.normalized.txt',
  contentSha256: 'b'.repeat(64),
  normalizedSha256: null,
  completenessMarkerPresent: true,
  citationUrls: [{ url: 'https://example.com/pricing', origin: 'extracted' as const }],
}

function leaseRow(overrides: Record<string, unknown> = {}) {
  return {
    job_id: JOB_ID,
    report_id: REPORT_ID,
    attempts: 1,
    max_attempts: 3,
    lease_expires_at: new Date('2026-08-05T20:00:00.000Z'),
    platform_id: PLATFORM_ID,
    platform_slug: 'example-agent',
    platform_name: 'Example Agent',
    homepage_url: 'https://example.com/',
    research_run_id: RUN_ID,
    prompt_version: 'deep-research-platform/1',
    report_date: '2026-08-05',
    processing_mode: 'hermes_job',
    normalized_storage_key: 'reports/2026/08/abc.normalized.txt',
    content_sha256: 'b'.repeat(64),
    normalized_sha256: null,
    completeness_marker_present: true,
    citation_urls: [{ url: 'https://example.com/pricing', origin: 'extracted' }],
    ...overrides,
  }
}

const CAPTURED_SOURCE = {
  id: SOURCE_ID,
  url: 'https://example.com/pricing',
  storage_key: 'sources/2026/08/def.html',
  content_sha256: 'c'.repeat(64),
}

/** A finding whose source is the one captured citation. */
function finding(overrides: Record<string, unknown> = {}) {
  return {
    attribute: 'pricing.monthly_usd',
    statement: 'The Pro plan costs 20 USD per month.',
    sourceUrl: 'https://example.com/pricing',
    sourceType: 'vendor_pricing',
    sourceExcerpt: 'The Pro plan costs 20 USD per month.',
    valueNumber: 20,
    unit: 'USD/month',
    validForDays: 90,
    ...overrides,
  }
}

function result(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: RESULT_SCHEMA_VERSION,
    platformSlug: 'example-agent',
    findings: [finding()],
    unanswered: [],
    ...overrides,
  }
}

/** Builds a packet the way `prepareReportPacket` would, for ingestion tests. */
async function preparedPacket() {
  primePrepare()
  const prepared = await prepareReportPacket(LEASED)
  resetMocks()
  return prepared
}

/** Storage + capture + transaction responses for one successful preparation. */
function primePrepare() {
  getObjectMock.mockResolvedValue({
    body: new Uint8Array(REPORT_BYTES),
    contentType: 'text/plain',
    byteSize: REPORT_BYTES.byteLength,
  })
  // No pre-existing source for this URL, so it is fetched and captured.
  sqlOneMock.mockResolvedValue(null)
  captureSourceMock.mockResolvedValue(CAPTURED_SOURCE)
  clientQuery.mockImplementation(async (text: string) => {
    if (text.includes('FROM job_inputs')) return { rows: [{ next: 2 }] }
    return { rows: [{ id: 'ok' }] }
  })
}

function resetMocks() {
  vi.clearAllMocks()
}

beforeEach(() => {
  vi.clearAllMocks()
})

// ---------------------------------------------------------------------------
// Leasing
// ---------------------------------------------------------------------------

describe('leasing a report for processing', () => {
  it('claims the job in one atomic statement rather than reading then writing', async () => {
    sqlOneMock.mockResolvedValue(leaseRow())

    await leaseReportForProcessing({ workerId: 'worker-1' })

    expect(sqlOneMock).toHaveBeenCalledTimes(1)
    const [text] = sqlOneMock.mock.calls[0] as [string, unknown[]]
    expect(text).toMatch(/^\s*UPDATE jobs/)
    expect(text).toContain('FOR UPDATE OF j SKIP LOCKED')
    // Without this the same report is handed to two workers the moment a lease
    // lapses mid-poll.
    expect(text).toMatch(/attempts\s*=\s*attempts \+ 1/)
  })

  it('only considers work that is due, retryable, and not already held', async () => {
    sqlOneMock.mockResolvedValue(leaseRow())

    await leaseReportForProcessing({ workerId: 'worker-1' })

    const [text] = sqlOneMock.mock.calls[0] as [string]
    expect(text).toContain('run_after <= now()')
    expect(text).toContain('attempts < j.max_attempts')
    expect(text).toContain("j.status = 'pending'")
    expect(text).toContain('lease_expires_at < now()')
    expect(text).toContain("kind = 'claim_extraction'")
  })

  it('bounds the lease with an expiry so a dead worker does not strand the report', async () => {
    sqlOneMock.mockResolvedValue(leaseRow())

    const leased = await leaseReportForProcessing({ workerId: 'worker-1' })

    const [text, params] = sqlOneMock.mock.calls[0] as [string, unknown[]]
    expect(text).toContain('lease_expires_at = now() + make_interval')
    expect(typeof params[1]).toBe('number')
    expect(params[1] as number).toBeGreaterThan(0)
    expect(leased?.leaseExpiresAt).toBeInstanceOf(Date)
  })

  it('returns null when there is nothing to do', async () => {
    sqlOneMock.mockResolvedValue(null)

    expect(await leaseReportForProcessing({ workerId: 'worker-1' })).toBeNull()
  })

  it('can be aimed at one report without widening what else it may claim', async () => {
    sqlOneMock.mockResolvedValue(leaseRow())

    await leaseReportForProcessing({ workerId: 'worker-1', reportId: REPORT_ID })

    const [, params] = sqlOneMock.mock.calls[0] as [string, unknown[]]
    expect(params).toContain(REPORT_ID)
  })
})

// ---------------------------------------------------------------------------
// Preparing the packet
// ---------------------------------------------------------------------------

describe('preparing the packet', () => {
  it('digests the bytes it actually retrieved rather than trusting the row', async () => {
    primePrepare()

    const prepared = await prepareReportPacket(LEASED)

    expect(getObjectMock).toHaveBeenCalledWith(LEASED.normalizedStorageKey)
    expect(prepared.packet.report.normalizedSha256).toBe(NORMALIZED_SHA)
  })

  it('refuses when a re-preparation retrieves different bytes than the first one did', async () => {
    primePrepare()

    await expect(
      prepareReportPacket({ ...LEASED, normalizedSha256: 'f'.repeat(64) }),
    ).rejects.toMatchObject({ code: 'report_tampered' })

    // Nothing was written: a report whose stored object moved under it is not a
    // report to build a packet from.
    expect(transactionMock).not.toHaveBeenCalled()
  })

  it('captures a snapshot behind each cited URL through the SSRF-guarded path', async () => {
    primePrepare()

    await prepareReportPacket(LEASED)

    expect(captureSourceMock).toHaveBeenCalledTimes(1)
    expect(captureSourceMock).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://example.com/pricing',
        platformId: PLATFORM_ID,
      }),
    )
  })

  it('reuses a snapshot that already exists instead of re-fetching the page', async () => {
    primePrepare()
    sqlOneMock.mockResolvedValue(CAPTURED_SOURCE)

    const prepared = await prepareReportPacket(LEASED)

    expect(captureSourceMock).not.toHaveBeenCalled()
    expect(prepared.packet.citations[0]?.status).toBe('already_captured')
    expect(prepared.packet.citations[0]?.sourceId).toBe(SOURCE_ID)
  })

  it('records a failed capture as an uncaptured citation instead of failing the run', async () => {
    primePrepare()
    captureSourceMock.mockRejectedValue(
      Object.assign(new Error('Upstream returned HTTP 503'), { code: 'http_error' }),
    )

    const prepared = await prepareReportPacket(LEASED)

    expect(prepared.packet.citations[0]?.status).toBe('not_captured')
    expect(prepared.packet.citations[0]?.failure).toContain('503')
    // The packet still says, in its own warnings, that a finding sourced here
    // cannot be accepted.
    expect(prepared.packet.warnings.join(' ')).toContain('https://example.com/pricing')
  })

  it('stops fetching at the capture budget and marks the remainder rather than silently dropping them', async () => {
    primePrepare()
    const many = Array.from({ length: MAX_CAPTURES_PER_REPORT + 3 }, (_, i) => ({
      url: `https://example.com/page-${i}`,
      origin: 'extracted' as const,
    }))

    const prepared = await prepareReportPacket({ ...LEASED, citationUrls: many })

    expect(captureSourceMock).toHaveBeenCalledTimes(MAX_CAPTURES_PER_REPORT)
    const skipped = prepared.packet.citations.filter(
      (c) => c.status === 'skipped_over_limit',
    )
    expect(skipped.length).toBeGreaterThan(0)
  })

  it('hands the packet over by writing it where the worker can read it, calling nothing', async () => {
    primePrepare()

    await prepareReportPacket(LEASED)

    const statements = clientQuery.mock.calls.map(([text]) => text as string)
    expect(statements.some((t) => t.includes('INSERT INTO job_inputs'))).toBe(true)
    expect(statements.some((t) => t.includes('UPDATE research_reports'))).toBe(true)
    expect(statements.some((t) => t.includes('INSERT INTO audit_log'))).toBe(true)
    // The queue is the whole Hermes interface. Nothing here submits a result.
    expect(submitJobResultMock).not.toHaveBeenCalled()
  })

  it('records the packet digest so a result can be tied to the packet that produced it', async () => {
    primePrepare()

    const prepared = await prepareReportPacket(LEASED)

    expect(prepared.packetSha256).toBe(packetDigest(prepared.packet))
    const update = clientQuery.mock.calls.find(([text]) =>
      (text as string).includes('UPDATE research_reports'),
    )
    expect(update?.[1]).toContain(prepared.packetSha256)
  })

  it('gives back a submission envelope naming the packet the result must answer', async () => {
    primePrepare()

    const prepared = await prepareReportPacket(LEASED)
    const envelope = JSON.parse(prepared.submissionTemplate)

    expect(envelope.submissionVersion).toBe(RESEARCH_SUBMISSION_VERSION)
    expect(envelope.packetVersion).toBe(RESEARCH_PACKET_VERSION)
    expect(envelope.packetSha256).toBe(prepared.packetSha256)
    expect(envelope.jobId).toBe(JOB_ID)
    expect(envelope.reportId).toBe(REPORT_ID)
  })
})

// ---------------------------------------------------------------------------
// Ingesting the result
// ---------------------------------------------------------------------------

/**
 * Wires the transaction client for one ingestion.
 *
 * `overrides` replaces the row a given statement returns, so each test states
 * only the condition it is about.
 */
function primeIngest(
  prepared: { packet: unknown; packetSha256: string },
  overrides: {
    job?: Record<string, unknown> | null
    report?: Record<string, unknown> | null
    input?: Record<string, unknown> | null
    duplicate?: Record<string, unknown> | null
  } = {},
) {
  const job =
    overrides.job === undefined
      ? { id: JOB_ID, status: 'leased', attempts: 1, max_attempts: 3 }
      : overrides.job
  const report =
    overrides.report === undefined
      ? {
          id: REPORT_ID,
          job_id: JOB_ID,
          platform_slug: 'example-agent',
          packet_sha256: prepared.packetSha256,
          packet_prepared_at: new Date(),
          intake_state: 'pending',
        }
      : overrides.report
  const input =
    overrides.input === undefined
      ? { payload: { kind: 'research_packet', packetSha256: prepared.packetSha256, packet: prepared.packet } }
      : overrides.input

  clientQuery.mockImplementation(async (text: string) => {
    if (text.includes('FROM jobs WHERE id')) return { rows: job ? [job] : [] }
    if (text.includes('FROM research_reports WHERE job_id')) {
      return { rows: report ? [report] : [] }
    }
    if (text.includes('FROM job_inputs')) return { rows: input ? [input] : [] }
    if (text.includes('payload_sha256 = $2')) {
      return { rows: overrides.duplicate ? [overrides.duplicate] : [] }
    }
    if (text.includes('FROM job_results')) return { rows: [{ next: 1 }] }
    if (text.includes('INSERT INTO job_results')) return { rows: [{ id: RESULT_ID }] }
    return { rows: [] }
  })
}

function submission(prepared: { packetSha256: string }, overrides: Record<string, unknown> = {}) {
  return {
    submissionVersion: RESEARCH_SUBMISSION_VERSION,
    packetVersion: RESEARCH_PACKET_VERSION,
    packetSha256: prepared.packetSha256,
    jobId: JOB_ID,
    reportId: REPORT_ID,
    result: result(),
    ...overrides,
  }
}

const VIA = { submittedVia: 'manual' as const, submittedBy: ACTOR_ID }

describe('ingesting a submitted result', () => {
  it('accepts a result whose every finding stands on a captured snapshot', async () => {
    const prepared = await preparedPacket()
    primeIngest(prepared)

    const outcome = await ingestResearchResult({ submission: submission(prepared), ...VIA })

    expect(outcome.outcome).toBe('accepted')
    expect(outcome.exceptions).toEqual([])
    expect(outcome.resultId).toBe(RESULT_ID)
  })

  it('writes the result and the transition in one transaction, never through submitJobResult', async () => {
    const prepared = await preparedPacket()
    primeIngest(prepared)

    await ingestResearchResult({ submission: submission(prepared), ...VIA })

    expect(transactionMock).toHaveBeenCalledTimes(1)
    const statements = clientQuery.mock.calls.map(([text]) => text as string)
    expect(statements.some((t) => t.includes('INSERT INTO job_results'))).toBe(true)
    expect(statements.some((t) => t.includes('UPDATE research_reports'))).toBe(true)
    expect(statements.some((t) => t.includes('UPDATE jobs'))).toBe(true)
    // submitJobResult opens its own transaction; calling it here would split
    // the result row from the transition it is supposed to be atomic with.
    expect(submitJobResultMock).not.toHaveBeenCalled()
  })

  it('locks the job row before deciding anything about it', async () => {
    const prepared = await preparedPacket()
    primeIngest(prepared)

    await ingestResearchResult({ submission: submission(prepared), ...VIA })

    const first = clientQuery.mock.calls[0]?.[0] as string
    expect(first).toContain('FOR UPDATE')
  })

  it('never marks a result accepted for publication', async () => {
    const prepared = await preparedPacket()
    primeIngest(prepared)

    await ingestResearchResult({ submission: submission(prepared), ...VIA })

    const insert = clientQuery.mock.calls.find(([text]) =>
      (text as string).includes('INSERT INTO job_results'),
    )
    // accepted has a false default and is not in the column list: an operator
    // flips it from the review screen, one result at a time.
    expect(insert?.[0]).not.toContain('accepted')
  })

  it.each([
    ['a submission that is not an object', 'nope'],
    ['an envelope from an older submission version', { submissionVersion: 'research-submission/0' }],
    ['a job id that is not a uuid', { jobId: 'not-a-uuid' }],
    ['a packet digest that is not a digest', { packetSha256: 'short' }],
  ])('refuses %s before opening a transaction', async (_label, overrides) => {
    const prepared = await preparedPacket()
    primeIngest(prepared)

    const payload =
      typeof overrides === 'string'
        ? overrides
        : submission(prepared, overrides as Record<string, unknown>)

    await expect(
      ingestResearchResult({ submission: payload, ...VIA }),
    ).rejects.toBeInstanceOf(ProcessingError)
    expect(transactionMock).not.toHaveBeenCalled()
  })

  it('refuses a result that does not satisfy the result schema, naming the fields', async () => {
    const prepared = await preparedPacket()
    primeIngest(prepared)

    const bad = submission(prepared, {
      result: result({ findings: [finding({ sourceExcerpt: undefined })] }),
    })

    await expect(
      ingestResearchResult({ submission: bad, ...VIA }),
    ).rejects.toMatchObject({ code: 'invalid_result' })
    expect(transactionMock).not.toHaveBeenCalled()
  })

  it('refuses a result answering a packet that is no longer the current one', async () => {
    const prepared = await preparedPacket()
    primeIngest(prepared, {
      report: {
        id: REPORT_ID,
        job_id: JOB_ID,
        platform_slug: 'example-agent',
        packet_sha256: 'e'.repeat(64),
        packet_prepared_at: new Date(),
        intake_state: 'pending',
      },
    })

    await expect(
      ingestResearchResult({ submission: submission(prepared), ...VIA }),
    ).rejects.toMatchObject({ code: 'stale_packet' })
  })

  it('refuses a result whose packet has aged out, rather than trusting stale research', async () => {
    const prepared = await preparedPacket()
    primeIngest(prepared, {
      report: {
        id: REPORT_ID,
        job_id: JOB_ID,
        platform_slug: 'example-agent',
        packet_sha256: prepared.packetSha256,
        packet_prepared_at: new Date(Date.now() - PACKET_MAX_AGE_MS - 60_000),
        intake_state: 'pending',
      },
    })

    await expect(
      ingestResearchResult({ submission: submission(prepared), ...VIA }),
    ).rejects.toMatchObject({ code: 'stale_packet' })
  })

  it('refuses when the stored packet no longer digests to what the report recorded', async () => {
    const prepared = await preparedPacket()
    primeIngest(prepared, {
      input: {
        payload: {
          kind: 'research_packet',
          packetSha256: prepared.packetSha256,
          packet: { ...(prepared.packet as Record<string, unknown>), jobId: 'tampered' },
        },
      },
    })

    await expect(
      ingestResearchResult({ submission: submission(prepared), ...VIA }),
    ).rejects.toMatchObject({ code: 'packet_mismatch' })
  })

  it('refuses a submission whose report id does not belong to the job it names', async () => {
    const prepared = await preparedPacket()
    primeIngest(prepared)

    const mismatched = submission(prepared, { reportId: PLATFORM_ID })

    await expect(
      ingestResearchResult({ submission: mismatched, ...VIA }),
    ).rejects.toMatchObject({ code: 'identity_mismatch' })
  })

  it('sends a finding with no captured snapshot behind it to repair rather than accepting it', async () => {
    const prepared = await preparedPacket()
    primeIngest(prepared)

    const unsourced = submission(prepared, {
      result: result({
        findings: [finding({ sourceUrl: 'https://example.com/never-cited' })],
      }),
    })

    const outcome = await ingestResearchResult({ submission: unsourced, ...VIA })

    expect(outcome.outcome).toBe('repair_required')
    expect(outcome.exceptions.join(' ')).toContain('https://example.com/never-cited')

    const update = clientQuery.mock.calls.find(([text]) =>
      (text as string).includes('UPDATE research_reports'),
    )
    expect(update?.[1]).toContain('repair_required')
  })

  it('sends a result for the wrong platform to repair', async () => {
    const prepared = await preparedPacket()
    primeIngest(prepared)

    const wrong = submission(prepared, {
      result: result({ platformSlug: 'some-other-agent' }),
    })

    const outcome = await ingestResearchResult({ submission: wrong, ...VIA })

    expect(outcome.outcome).toBe('repair_required')
    expect(outcome.exceptions.join(' ')).toMatch(/platform/i)
  })

  it('retains the packet truncation warning on the record instead of discarding it', async () => {
    primePrepare()
    const prepared = await prepareReportPacket({
      ...LEASED,
      completenessMarkerPresent: false,
    })
    vi.clearAllMocks()
    primeIngest(prepared)

    const outcome = await ingestResearchResult({ submission: submission(prepared), ...VIA })

    expect(outcome.warnings.join(' ')).toMatch(/cut off|complete/i)
    // Still ingestible: a truncated report produces findings a person can read,
    // as long as each one is sourced. The warning is what makes that visible.
    expect(outcome.outcome).toBe('accepted')
  })

  it('returns the first result unchanged when the same payload is submitted twice', async () => {
    const prepared = await preparedPacket()
    primeIngest(prepared, {
      duplicate: { id: RESULT_ID, version: 1, payload_sha256: 'x'.repeat(64) },
    })

    const outcome = await ingestResearchResult({ submission: submission(prepared), ...VIA })

    expect(outcome.duplicate).toBe(true)
    expect(outcome.resultId).toBe(RESULT_ID)
    const statements = clientQuery.mock.calls.map(([text]) => text as string)
    expect(statements.some((t) => t.includes('INSERT INTO job_results'))).toBe(false)
    expect(statements.some((t) => t.includes('UPDATE jobs'))).toBe(false)
  })

  it('refuses a job that is finished with', async () => {
    const prepared = await preparedPacket()
    primeIngest(prepared, {
      job: { id: JOB_ID, status: 'cancelled', attempts: 1, max_attempts: 3 },
    })

    await expect(
      ingestResearchResult({ submission: submission(prepared), ...VIA }),
    ).rejects.toMatchObject({ code: 'invalid_state' })
  })

  it('refuses a job that does not exist', async () => {
    const prepared = await preparedPacket()
    primeIngest(prepared, { job: null })

    await expect(
      ingestResearchResult({ submission: submission(prepared), ...VIA }),
    ).rejects.toMatchObject({ code: 'not_found' })
  })

  it('dead-letters a repair on the last attempt instead of re-queuing forever', async () => {
    const prepared = await preparedPacket()
    primeIngest(prepared, {
      job: { id: JOB_ID, status: 'leased', attempts: 3, max_attempts: 3 },
    })

    const unsourced = submission(prepared, {
      result: result({ findings: [finding({ sourceUrl: 'https://example.com/nope' })] }),
    })
    await ingestResearchResult({ submission: unsourced, ...VIA })

    const update = clientQuery.mock.calls.find(([text]) =>
      (text as string).includes('UPDATE jobs'),
    )
    expect(update?.[1]).toContain('dead_letter')
  })
})

describe('the submission envelope', () => {
  it('is the shape the packet instructions tell a reader to return', async () => {
    const envelope = JSON.parse(
      buildSubmissionTemplate({
        packetSha256: 'a'.repeat(64),
        jobId: JOB_ID,
        reportId: REPORT_ID,
        resultTemplate: JSON.stringify({ schemaVersion: RESULT_SCHEMA_VERSION }),
      }),
    )

    expect(envelope.submissionVersion).toBe(RESEARCH_SUBMISSION_VERSION)
    expect(envelope.result.schemaVersion).toBe(RESULT_SCHEMA_VERSION)
  })
})
