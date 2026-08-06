/**
 * Direct-to-private-storage upload tests (SPEC.md §8.3, src/lib/research/upload.ts).
 *
 * The module under test is written as though the browser holding the signed
 * PUT URL were hostile. The properties this file exists to hold, in the same
 * order the module states them:
 *
 *   1. Reserve writes the manifest row BEFORE it signs a URL — a signed URL
 *      with no reservation behind it is a credential with no audit record.
 *   2. The signed key is a random staging key under `uploads/`, never the
 *      content-addressed key the report is stored under and never the
 *      operator's filename.
 *   3. Finalize is single-use, claimed by a conditional UPDATE, so two
 *      concurrent finalizes cannot both proceed.
 *   4. The declared digest is a checked claim, not a trusted fact: finalize
 *      reads the object back and hashes it. A byte mismatch — size, type, or
 *      checksum — refuses before `intakeResearchReport` is ever called.
 *   5. Every fact the report is recorded under (platform, run, mode, date,
 *      citations, replacePrevious) comes off the reservation row written at
 *      reserve time, never off anything finalize's caller sends.
 *   6. Finalize decides nothing about identity itself — it hands verified
 *      bytes to the same `intakeResearchReport` the paste path calls, and
 *      settles on whatever that function decides (including a duplicate).
 *
 * The database and storage are mocked. Nothing here needs Postgres or R2 to be
 * true — which is also why a green run is not evidence that the live adapters
 * work against real infrastructure.
 */
import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { sqlMock, sqlOneMock, clientQueryMock } = vi.hoisted(() => ({
  sqlMock: vi.fn(),
  sqlOneMock: vi.fn(),
  clientQueryMock: vi.fn(),
}))
// `transaction` runs its callback against a client, so the fake client is what
// the reserve path's advisory lock, cap/rate count, and INSERT all go through.
vi.mock('../../src/lib/db', () => ({
  sql: sqlMock,
  sqlOne: sqlOneMock,
  transaction: (fn: (client: { query: typeof clientQueryMock }) => unknown) =>
    fn({ query: clientQueryMock }),
}))

const { presignUploadMock, headObjectMock, getObjectMock, putObjectMock } = vi.hoisted(() => ({
  presignUploadMock: vi.fn(),
  headObjectMock: vi.fn(),
  getObjectMock: vi.fn(),
  putObjectMock: vi.fn(),
}))
vi.mock('../../src/lib/storage', () => ({
  getReportStorage: () => ({
    presignUpload: presignUploadMock,
    headObject: headObjectMock,
    getObject: getObjectMock,
    putObject: putObjectMock,
  }),
}))

const { intakeResearchReportMock } = vi.hoisted(() => ({
  intakeResearchReportMock: vi.fn(),
}))
// The real IntakeError and ACCEPTED_CONTENT_TYPES are used so this file tests
// against the actual allowlist and the actual error class finalize is meant
// to propagate unchanged — only the decision function itself is replaced.
vi.mock('../../src/lib/research/intake', async () => {
  const actual = await vi.importActual<typeof import('../../src/lib/research/intake')>(
    '../../src/lib/research/intake',
  )
  return {
    ...actual,
    intakeResearchReport: intakeResearchReportMock,
  }
})

import { IntakeError } from '../../src/lib/research/intake'
import { DEEP_RESEARCH_PROMPT_VERSION } from '../../src/lib/research/prompt'
import {
  finalizeGraceSeconds,
  maxDirectUploadReportBytes,
  uploadReservationTtlSeconds,
} from '../../src/lib/env'
import {
  DIRECT_UPLOAD_REBUILD_REQUIRED_MESSAGE,
  DIRECT_UPLOAD_UNAVAILABLE_MESSAGE,
  finalizeReportUpload,
  reserveReportUpload,
  sweepUploadReservations,
  UploadError,
} from '../../src/lib/research/upload'

const PLATFORM = {
  id: '11111111-1111-4111-8111-111111111111',
  slug: 'example-agent',
  name: 'Example Agent',
}
const RUN_ID = '22222222-2222-4222-8222-222222222222'
const ACTOR_ID = '33333333-3333-4333-8333-333333333333'
const ACTOR_EMAIL = 'mike@onlinebusiness.com'
const RESERVATION_ID = '44444444-4444-4444-8444-444444444444'

/**
 * The origin every presign mock in this file signs against.
 *
 * It doubles as the origin the build is pretended to have granted, because
 * those two being the same value is the property `reserveReportUpload` now
 * enforces: a signed URL pointing anywhere the built policy does not name is a
 * URL the browser will refuse.
 */
const SIGNED_ORIGIN = 'https://storage.example'

const REPORT_TEXT = 'The Pro plan costs 20 USD per month.'
const BYTES = Buffer.from(REPORT_TEXT, 'utf8')
const SHA256 = createHash('sha256').update(BYTES).digest('hex')

function baseReserveInput(overrides: Record<string, unknown> = {}) {
  return {
    platformId: PLATFORM.id,
    researchRunId: RUN_ID,
    promptVersion: DEEP_RESEARCH_PROMPT_VERSION,
    reportDate: '2026-08-06',
    mode: 'hermes_job',
    declaredContentType: 'text/markdown',
    byteSize: BYTES.byteLength,
    declaredSha256: SHA256,
    originalFilename: 'weekly-report.md',
    referenceUrl: null,
    operatorCitationUrls: [],
    notes: null,
    complete: true,
    replacePrevious: false,
    actorId: ACTOR_ID,
    actorEmail: ACTOR_EMAIL,
    ...overrides,
  }
}

function baseFinalizeInput(overrides: Record<string, unknown> = {}) {
  return {
    reservationId: RESERVATION_ID,
    actorId: ACTOR_ID,
    actorEmail: ACTOR_EMAIL,
    ...overrides,
  }
}

/** A row exactly as `reserveReportUpload` would have written it. */
function buildReservationRow(overrides: Record<string, unknown> = {}) {
  return {
    id: RESERVATION_ID,
    storage_key: 'uploads/2026/08/staged-object.md',
    platform_id: PLATFORM.id,
    research_run_id: RUN_ID,
    prompt_version: DEEP_RESEARCH_PROMPT_VERSION,
    report_date: '2026-08-06',
    report_date_text: '2026-08-06',
    processing_mode: 'hermes_job',
    content_type: 'text/markdown',
    byte_size: BYTES.byteLength,
    declared_sha256: SHA256,
    original_filename: 'weekly-report.md',
    reference_url: null,
    operator_citation_urls: [],
    notes: null,
    replace_previous: false,
    state: 'finalizing',
    failure_reason: null,
    report_id: null,
    upload_expires_at: new Date(Date.now() - 30_000),
    finalize_expires_at: new Date(Date.now() + 60_000),
    created_by: ACTOR_ID,
    ...overrides,
  }
}

function intakeOutcome(overrides: Record<string, unknown> = {}) {
  return {
    reportId: 'report-1',
    jobId: 'job-1',
    disposition: 'create',
    duplicate: false,
    contentSha256: SHA256,
    originalStorageKey: `reports/2026/08/${SHA256}.md`,
    normalizedStorageKey: `reports/2026/08/${SHA256}.normalized.txt`,
    citationCount: 1,
    completenessMarkerPresent: true,
    intakeState: 'pending',
    quarantineReason: null,
    supersededReportId: null,
    identityWarnings: [],
    ...overrides,
  }
}

/** The happy-path storage script: the reserved bytes are exactly what is stored. */
function primeMatchingObject(): void {
  headObjectMock.mockResolvedValue({
    exists: true,
    byteSize: BYTES.byteLength,
    contentType: 'text/markdown',
  })
  getObjectMock.mockResolvedValue({
    body: BYTES,
    contentType: 'text/markdown',
    byteSize: BYTES.byteLength,
  })
}

/** The reserve transaction's script: advisory lock, then counts, then insert. */
function primeReserveTransaction(
  counts: { active: number; recent: number } = { active: 0, recent: 0 },
  inserted: { id: string } | null = { id: RESERVATION_ID },
): void {
  clientQueryMock.mockReset()
  clientQueryMock.mockImplementation(async (text: string) => {
    if (text.includes('pg_advisory_xact_lock')) return { rows: [] }
    if (text.includes('count(*)')) {
      return { rows: [{ active: String(counts.active), recent: String(counts.recent) }] }
    }
    if (text.includes('INSERT INTO research_upload_reservations')) {
      return { rows: inserted ? [inserted] : [] }
    }
    return { rows: [] }
  })
}

beforeEach(() => {
  // The feature is fail-closed by default; every reserve test below is testing
  // what happens once the owner has asserted the bucket is provisioned AND the
  // build granted the browser an origin to send the PUT to. Both are required:
  // the second is what the delivered Content-Security-Policy actually says, it
  // is baked when the site is built, and the runtime flag alone means nothing.
  process.env.R2_DIRECT_UPLOAD_READY = 'true'
  process.env.CSP_DIRECT_UPLOAD_ORIGIN = SIGNED_ORIGIN
  primeReserveTransaction()
  sqlMock.mockReset()
  sqlOneMock.mockReset()
  presignUploadMock.mockReset()
  headObjectMock.mockReset()
  getObjectMock.mockReset()
  putObjectMock.mockReset()
  intakeResearchReportMock.mockReset()
  sqlMock.mockResolvedValue([])
})

// ---------------------------------------------------------------------------
// reserveReportUpload
// ---------------------------------------------------------------------------

describe('reserveReportUpload', () => {
  it('refuses an unsupported content type and neither signs nor inserts', async () => {
    await expect(
      reserveReportUpload(baseReserveInput({ declaredContentType: 'application/pdf' })),
    ).rejects.toMatchObject({ code: 'unsupported_content_type' })
    expect(sqlOneMock).not.toHaveBeenCalled()
    expect(presignUploadMock).not.toHaveBeenCalled()
  })

  it('refuses a byteSize over the direct-upload cap, nothing signed', async () => {
    const limit = maxDirectUploadReportBytes()
    await expect(
      reserveReportUpload(baseReserveInput({ byteSize: limit + 1 })),
    ).rejects.toMatchObject({ code: 'too_large' })
    expect(sqlOneMock).not.toHaveBeenCalled()
    expect(presignUploadMock).not.toHaveBeenCalled()
  })

  it('refuses an unknown platform, nothing signed', async () => {
    sqlOneMock.mockResolvedValueOnce(null) // the platform lookup
    await expect(reserveReportUpload(baseReserveInput())).rejects.toMatchObject({
      code: 'unknown_platform',
    })
    expect(sqlOneMock).toHaveBeenCalledTimes(1) // the lookup, never the insert
    expect(presignUploadMock).not.toHaveBeenCalled()
  })

  it('refuses when the operator has not confirmed completeness', async () => {
    await expect(
      reserveReportUpload(baseReserveInput({ complete: false })),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    expect(sqlOneMock).not.toHaveBeenCalled()
    expect(presignUploadMock).not.toHaveBeenCalled()
  })

  it('refuses a declared digest that is not 64 lowercase hex characters', async () => {
    await expect(
      reserveReportUpload(baseReserveInput({ declaredSha256: 'ABCDEF' })),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    expect(sqlOneMock).not.toHaveBeenCalled()
    expect(presignUploadMock).not.toHaveBeenCalled()
  })

  it('inserts the reservation row before signing the URL', async () => {
    sqlOneMock.mockResolvedValueOnce(PLATFORM)
    presignUploadMock.mockResolvedValueOnce({
      url: 'https://storage.example/signed',
      expiresAt: new Date(Date.now() + 900_000),
      requiredHeaders: { 'content-type': 'text/markdown' },
    })

    await reserveReportUpload(baseReserveInput())

    // Global call order proves the INSERT happened before the (separately
    // mocked) presign call: a signed URL with no reservation behind it is a
    // browser-facing credential with no audit record.
    const insertCall = clientQueryMock.mock.calls.findIndex((call) =>
      String(call[0]).includes('INSERT INTO research_upload_reservations'),
    )
    expect(insertCall).toBeGreaterThanOrEqual(0)
    const insertOrder = clientQueryMock.mock.invocationCallOrder[insertCall]
    const presignOrder = presignUploadMock.mock.invocationCallOrder[0]
    expect(insertOrder).toBeLessThan(presignOrder as number)
  })

  it('signs a random staging key, never the content-addressed or filename-bearing one', async () => {
    sqlOneMock.mockResolvedValueOnce(PLATFORM)
    presignUploadMock.mockResolvedValueOnce({
      url: 'https://storage.example/signed',
      expiresAt: new Date(Date.now() + 900_000),
      requiredHeaders: { 'content-type': 'text/markdown' },
    })

    const reserved = await reserveReportUpload(baseReserveInput())

    expect(reserved.storageKey.startsWith('uploads/')).toBe(true)
    // Not content-addressed: signing the digest's own key would let unhashed
    // bytes occupy the slot a later honest report would be stored under.
    expect(reserved.storageKey).not.toContain(SHA256)
    // The operator's filename is attacker-influenced text and must not reach a path.
    expect(reserved.storageKey).not.toContain('weekly-report')
    expect(reserved.storageKey.endsWith('.md')).toBe(true)
  })

  it('pins the same contentType and byteSize on the presigned request as on the row', async () => {
    sqlOneMock.mockResolvedValueOnce(PLATFORM)
    presignUploadMock.mockResolvedValueOnce({
      url: 'https://storage.example/signed',
      expiresAt: new Date(Date.now() + 900_000),
      requiredHeaders: {},
    })

    await reserveReportUpload(baseReserveInput({ byteSize: 12_345 }))

    expect(presignUploadMock).toHaveBeenCalledWith(
      expect.objectContaining({ contentType: 'text/markdown', byteSize: 12_345 }),
    )
  })

  it('marks the reservation failed and raises storage_failed when signing throws', async () => {
    sqlOneMock.mockResolvedValueOnce(PLATFORM)
    presignUploadMock.mockRejectedValueOnce(new Error('bucket unreachable'))

    const failure = await reserveReportUpload(baseReserveInput()).catch((error) => error)

    expect(failure).toBeInstanceOf(UploadError)
    expect(failure).toMatchObject({ code: 'storage_failed' })
    // No URL escapes: the caught error carries no signed-URL data at all.
    expect(failure).not.toHaveProperty('url')

    expect(sqlMock).toHaveBeenCalledWith(
      expect.stringMatching(/SET state = 'failed'/),
      expect.arrayContaining([RESERVATION_ID]),
    )
  })
})

// ---------------------------------------------------------------------------
// finalizeReportUpload
// ---------------------------------------------------------------------------

describe('finalizeReportUpload', () => {
  it('claims with a conditional UPDATE guarded by pending state and a future expiry', async () => {
    const row = buildReservationRow()
    sqlOneMock.mockResolvedValueOnce(row) // claim
    primeMatchingObject()
    intakeResearchReportMock.mockResolvedValueOnce(intakeOutcome())
    sqlOneMock.mockResolvedValueOnce({ id: RESERVATION_ID }) // settle

    await finalizeReportUpload(baseFinalizeInput())

    const claimSql = String(sqlOneMock.mock.calls[0]?.[0])
    // This is what makes the reservation single-use: only a still-open,
    // not-yet-expired row can be claimed at all.
    expect(claimSql).toMatch(/state = 'pending'/)
    // The FINALIZE deadline, not the URL's: an upload that used its whole window
    // must still have somewhere to land.
    expect(claimSql).toMatch(/finalize_expires_at > now\(\)/)
  })

  it.each([
    ['finalized', 'not_claimable'],
    ['expired', 'not_claimable'],
  ] as const)('explains a %s reservation as %s without calling intake', async (state, code) => {
    sqlOneMock.mockResolvedValueOnce(null) // claim finds nothing
    sqlOneMock.mockResolvedValueOnce({
      state,
      upload_expires_at: new Date(),
      finalize_expires_at: new Date(),
      report_id: null,
      resolved_report_id: null,
      created_by: ACTOR_ID,
    })

    await expect(finalizeReportUpload(baseFinalizeInput())).rejects.toMatchObject({ code })
    expect(intakeResearchReportMock).not.toHaveBeenCalled()
  })

  it('reports not_found when the reservation id names nothing at all', async () => {
    sqlOneMock.mockResolvedValueOnce(null) // claim finds nothing
    sqlOneMock.mockResolvedValueOnce(null) // and the explanatory read finds nothing either

    await expect(finalizeReportUpload(baseFinalizeInput())).rejects.toMatchObject({
      code: 'not_found',
    })
    expect(intakeResearchReportMock).not.toHaveBeenCalled()
  })

  it('lets exactly one of two concurrent finalizes reach intake', async () => {
    // A faithful stand-in for the database's own guarantee: the conditional
    // UPDATE can only ever flip 'pending' to 'finalizing' once. Dispatching on
    // the SQL text (rather than a call-order queue) keeps this correct
    // regardless of how the two calls interleave.
    let claimed = false
    sqlOneMock.mockImplementation(async (text: string) => {
      const sql = String(text)
      if (/state = 'pending'/.test(sql)) {
        if (claimed) return null
        claimed = true
        return buildReservationRow()
      }
      if (/SET state = \$2/.test(sql)) {
        return { id: RESERVATION_ID }
      }
      // The explanatory read for the loser.
      return {
        state: 'finalizing',
        upload_expires_at: new Date(Date.now() + 60_000),
        finalize_expires_at: new Date(Date.now() + 60_000),
        report_id: null,
        resolved_report_id: null,
        created_by: ACTOR_ID,
      }
    })
    primeMatchingObject()
    intakeResearchReportMock.mockResolvedValue(intakeOutcome())

    const results = await Promise.allSettled([
      finalizeReportUpload(baseFinalizeInput()),
      finalizeReportUpload(baseFinalizeInput()),
    ])

    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'not_claimable' })
    expect(intakeResearchReportMock).toHaveBeenCalledTimes(1)
  })

  it('refuses object_missing when nothing was uploaded, and fails the reservation', async () => {
    sqlOneMock.mockResolvedValueOnce(buildReservationRow())
    headObjectMock.mockResolvedValueOnce({ exists: false })

    await expect(finalizeReportUpload(baseFinalizeInput())).rejects.toMatchObject({
      code: 'object_missing',
    })
    expect(intakeResearchReportMock).not.toHaveBeenCalled()
    expect(sqlMock).toHaveBeenCalledWith(
      expect.stringMatching(/SET state = 'failed'/),
      expect.arrayContaining([RESERVATION_ID]),
    )
  })

  it('refuses object_mismatch when the stored byte size disagrees with the reservation', async () => {
    sqlOneMock.mockResolvedValueOnce(buildReservationRow())
    headObjectMock.mockResolvedValueOnce({
      exists: true,
      byteSize: BYTES.byteLength + 1,
      contentType: 'text/markdown',
    })

    await expect(finalizeReportUpload(baseFinalizeInput())).rejects.toMatchObject({
      code: 'object_mismatch',
    })
    expect(getObjectMock).not.toHaveBeenCalled()
    expect(intakeResearchReportMock).not.toHaveBeenCalled()
  })

  it('refuses object_mismatch when the bytes do not hash to the declared digest', async () => {
    // The single most important property in this file: same declared byte
    // count, different content. Only reading the bytes back and hashing them
    // can catch this — nothing R2's ETag or content-length reports would.
    const wrongBytes = Buffer.alloc(BYTES.byteLength, 0x62) // same length, wrong content
    sqlOneMock.mockResolvedValueOnce(buildReservationRow())
    headObjectMock.mockResolvedValueOnce({
      exists: true,
      byteSize: BYTES.byteLength,
      contentType: 'text/markdown',
    })
    getObjectMock.mockResolvedValueOnce({
      body: wrongBytes,
      contentType: 'text/markdown',
      byteSize: wrongBytes.byteLength,
    })

    await expect(finalizeReportUpload(baseFinalizeInput())).rejects.toMatchObject({
      code: 'object_mismatch',
    })
    expect(intakeResearchReportMock).not.toHaveBeenCalled()
    expect(sqlMock).toHaveBeenCalledWith(
      expect.stringMatching(/SET state = 'failed'/),
      expect.arrayContaining([RESERVATION_ID]),
    )
  })

  it('refuses object_mismatch when the stored content type disagrees with the reservation', async () => {
    sqlOneMock.mockResolvedValueOnce(buildReservationRow({ content_type: 'text/markdown' }))
    headObjectMock.mockResolvedValueOnce({
      exists: true,
      byteSize: BYTES.byteLength,
      contentType: 'text/html',
    })

    await expect(finalizeReportUpload(baseFinalizeInput())).rejects.toMatchObject({
      code: 'object_mismatch',
    })
    expect(getObjectMock).not.toHaveBeenCalled()
    expect(intakeResearchReportMock).not.toHaveBeenCalled()
  })

  it('hands verified bytes to intake with facts taken from the row, not the finalize call', async () => {
    const row = buildReservationRow({
      platform_id: PLATFORM.id,
      research_run_id: RUN_ID,
      processing_mode: 'manual',
      report_date: '2026-05-01',
      report_date_text: '2026-05-01',
      operator_citation_urls: ['https://example.com/pricing'],
      notes: 'From the direct-upload path.',
      replace_previous: true,
    })
    sqlOneMock.mockResolvedValueOnce(row)
    primeMatchingObject()
    intakeResearchReportMock.mockResolvedValueOnce(intakeOutcome({ reportId: 'report-9' }))
    sqlOneMock.mockResolvedValueOnce({ id: RESERVATION_ID })

    const outcome = await finalizeReportUpload(baseFinalizeInput())

    expect(intakeResearchReportMock).toHaveBeenCalledWith(
      expect.objectContaining({
        origin: 'direct_upload',
        complete: true,
        platformId: PLATFORM.id,
        researchRunId: RUN_ID,
        mode: 'manual',
        reportDate: '2026-05-01',
        operatorCitationUrls: ['https://example.com/pricing'],
        notes: 'From the direct-upload path.',
        replacePrevious: true,
      }),
    )
    // Provenance the log would otherwise not carry: which path the bytes
    // arrived on, and which reservation's signed URL wrote them. Enforcing
    // `created_by = actor` at claim time makes reserver and finalizer the same
    // person, so one actorId is the whole truth about who did this.
    expect(intakeResearchReportMock.mock.calls[0]?.[0]).toMatchObject({
      origin: 'direct_upload',
      reservationId: RESERVATION_ID,
      actorId: ACTOR_ID,
      actorEmail: ACTOR_EMAIL,
    })

    expect(sqlOneMock.mock.calls[1]?.[1]).toEqual([
      RESERVATION_ID,
      'finalized',
      'create',
      'report-9',
      null,
      null,
    ])
    expect(outcome.reportId).toBe('report-9')
    expect(outcome.reservationId).toBe(RESERVATION_ID)
  })

  it('settles as finalized against the existing report when intake resolves a duplicate', async () => {
    sqlOneMock.mockResolvedValueOnce(buildReservationRow())
    primeMatchingObject()
    intakeResearchReportMock.mockResolvedValueOnce(
      intakeOutcome({ reportId: 'report-existing', duplicate: true, disposition: 'duplicate' }),
    )
    sqlOneMock.mockResolvedValueOnce({ id: RESERVATION_ID })

    const outcome = await finalizeReportUpload(baseFinalizeInput())

    expect(outcome.duplicate).toBe(true)
    expect(outcome.reportId).toBe('report-existing')
    // Defensible on this path and only on this path: intake matched on the
    // checksum finalize already proved the stored object hashes to, so the bytes
    // this reservation authorised really are that report's bytes.
    expect(sqlOneMock.mock.calls[1]?.[1]).toEqual([
      RESERVATION_ID,
      'finalized',
      'duplicate',
      'report-existing',
      null,
      null,
    ])
  })

  it('fails the reservation but propagates the original IntakeError unchanged', async () => {
    sqlOneMock.mockResolvedValueOnce(buildReservationRow())
    primeMatchingObject()
    const original = new IntakeError('no_citations', 'No citations were found in the report.')
    intakeResearchReportMock.mockRejectedValueOnce(original)

    const failure = await finalizeReportUpload(baseFinalizeInput()).catch((error) => error)

    // Not replaced by a database error about recording the failure, and not
    // rewrapped as an UploadError — the same object that intake threw.
    expect(failure).toBe(original)
    expect(sqlMock).toHaveBeenCalledWith(
      expect.stringMatching(/SET state = 'failed'/),
      expect.arrayContaining([RESERVATION_ID, expect.stringContaining('no_citations')]),
    )
  })

  it('does nothing to storage beyond reading back the reserved object', async () => {
    sqlOneMock.mockResolvedValueOnce(buildReservationRow())
    primeMatchingObject()
    intakeResearchReportMock.mockResolvedValueOnce(intakeOutcome())
    sqlOneMock.mockResolvedValueOnce({ id: RESERVATION_ID })

    await finalizeReportUpload(baseFinalizeInput())

    // Writing/processing the report is intake's job (mocked away here);
    // finalize itself never touches putObject, and calls intake exactly once.
    expect(putObjectMock).not.toHaveBeenCalled()
    expect(intakeResearchReportMock).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------
// sweepUploadReservations
// ---------------------------------------------------------------------------

describe('sweepUploadReservations', () => {
  it('expires pending reservations and fails stale finalizing ones, deleting nothing from storage', async () => {
    sqlMock
      .mockResolvedValueOnce([{ id: 'expired-1' }, { id: 'expired-2' }])
      .mockResolvedValueOnce([{ id: 'stuck-1' }, { id: 'stuck-2' }, { id: 'stuck-3' }])

    const result = await sweepUploadReservations()

    expect(result).toEqual({ expired: 2, abandoned: 3 })

    const [expiredSql] = sqlMock.mock.calls[0] ?? []
    expect(String(expiredSql)).toMatch(/state = 'expired'/)
    const [abandonedSql] = sqlMock.mock.calls[1] ?? []
    expect(String(abandonedSql)).toMatch(/state = 'failed'/)
    expect(String(abandonedSql)).toMatch(/finalize_started_at/)

    // `StorageAdapter` has no delete verb by design; the sweep must not call
    // any of the storage mocks at all.
    expect(putObjectMock).not.toHaveBeenCalled()
    expect(headObjectMock).not.toHaveBeenCalled()
    expect(getObjectMock).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Fail-closed readiness, and bounds on minting write credentials
// ---------------------------------------------------------------------------

describe('reserveReportUpload, bounded', () => {
  it('refuses to sign anything at all unless the owner has asserted readiness', async () => {
    delete process.env.R2_DIRECT_UPLOAD_READY

    await expect(reserveReportUpload(baseReserveInput())).rejects.toMatchObject({
      code: 'not_ready',
    })
    // Nothing was read, nothing was written, nothing was signed. The bucket's
    // CORS policy and uploads/ lifecycle rule are Cloudflare-side prerequisites
    // this application cannot create, so the honest state is off.
    expect(sqlOneMock).not.toHaveBeenCalled()
    expect(clientQueryMock).not.toHaveBeenCalled()
    expect(presignUploadMock).not.toHaveBeenCalled()
  })

  it('treats any value other than the exact string "true" as not ready', async () => {
    process.env.R2_DIRECT_UPLOAD_READY = '1'
    await expect(reserveReportUpload(baseReserveInput())).rejects.toMatchObject({
      code: 'not_ready',
    })
  })

  it('refuses when the runtime flag is on but the build granted no storage origin', async () => {
    // The reproduced skew: an operator flips R2_DIRECT_UPLOAD_READY in the
    // hosting UI without triggering a rebuild. The delivered CSP still says
    // `connect-src 'self'`, so a signed URL would be minted and then refused by
    // the browser that was just served. Nothing may be signed.
    delete process.env.CSP_DIRECT_UPLOAD_ORIGIN

    await expect(reserveReportUpload(baseReserveInput())).rejects.toMatchObject({
      code: 'rebuild_required',
    })
    expect(sqlOneMock).not.toHaveBeenCalled()
    expect(clientQueryMock).not.toHaveBeenCalled()
    expect(presignUploadMock).not.toHaveBeenCalled()
  })

  it('names the rebuild as the operator action instead of misdiagnosing the bucket', async () => {
    delete process.env.CSP_DIRECT_UPLOAD_ORIGIN

    const failure = await reserveReportUpload(baseReserveInput()).catch((error) => error)

    // The whole cost of this bug was the misdirection: the browser-side symptom
    // is "Failed to fetch", which the uploader points at bucket CORS. The
    // message an operator actually receives must name the build.
    expect(failure.message).toMatch(/rebuild/i)
    expect(failure.message).toMatch(/Content-Security-Policy/)
    expect(failure.message).not.toBe(DIRECT_UPLOAD_UNAVAILABLE_MESSAGE)
    expect(failure.message).toBe(DIRECT_UPLOAD_REBUILD_REQUIRED_MESSAGE)
  })

  it('refuses a signed URL whose origin the built policy does not name', async () => {
    // The other half of the skew: the flag and the marker agree, but R2_ENDPOINT
    // or the bucket changed since the build, so the URL points somewhere the
    // policy never granted. The reservation is closed out rather than left
    // pending, and no URL is returned.
    sqlOneMock.mockResolvedValueOnce(PLATFORM)
    presignUploadMock.mockResolvedValueOnce({
      url: 'https://a-different-bucket.example.com/signed',
      expiresAt: new Date(Date.now() + 900_000),
      requiredHeaders: {},
    })

    const failure = await reserveReportUpload(baseReserveInput()).catch((error) => error)

    expect(failure).toBeInstanceOf(UploadError)
    expect(failure).toMatchObject({ code: 'rebuild_required' })
    expect(failure).not.toHaveProperty('url')
    expect(sqlMock).toHaveBeenCalledWith(
      expect.stringMatching(/SET state = 'failed'/),
      expect.arrayContaining([RESERVATION_ID]),
    )
  })

  it('signs normally when the signed origin is the one the build granted', async () => {
    // The mutation guard on the check above: it must not reject the happy path.
    sqlOneMock.mockResolvedValueOnce(PLATFORM)
    presignUploadMock.mockResolvedValueOnce({
      url: `${SIGNED_ORIGIN}/uploads/2026/08/staged.md?X-Amz-Signature=abc`,
      expiresAt: new Date(Date.now() + 900_000),
      requiredHeaders: {},
    })

    await expect(reserveReportUpload(baseReserveInput())).resolves.toMatchObject({
      reservationId: RESERVATION_ID,
    })
  })

  it('refuses when the operator already holds the maximum open reservations', async () => {
    sqlOneMock.mockResolvedValueOnce(PLATFORM)
    primeReserveTransaction({ active: 3, recent: 0 })

    await expect(reserveReportUpload(baseReserveInput())).rejects.toMatchObject({
      code: 'rate_limited',
    })
    // The cap is decided inside the transaction that would have inserted, so a
    // refusal cannot leave a row and cannot race a concurrent reserve.
    const inserted = clientQueryMock.mock.calls.some((call) =>
      String(call[0]).includes('INSERT INTO research_upload_reservations'),
    )
    expect(inserted).toBe(false)
    expect(presignUploadMock).not.toHaveBeenCalled()
  })

  it('refuses when the operator has exceeded the rate window', async () => {
    sqlOneMock.mockResolvedValueOnce(PLATFORM)
    primeReserveTransaction({ active: 0, recent: 12 })

    await expect(reserveReportUpload(baseReserveInput())).rejects.toMatchObject({
      code: 'rate_limited',
    })
    expect(presignUploadMock).not.toHaveBeenCalled()
  })

  it('takes a per-operator advisory lock so two reserves cannot both pass the cap', async () => {
    sqlOneMock.mockResolvedValueOnce(PLATFORM)
    presignUploadMock.mockResolvedValueOnce({
      url: 'https://storage.example/signed',
      expiresAt: new Date(Date.now() + 900_000),
      requiredHeaders: {},
    })

    await reserveReportUpload(baseReserveInput())

    const lock = clientQueryMock.mock.calls[0]
    expect(String(lock?.[0])).toContain('pg_advisory_xact_lock')
    expect(lock?.[1]).toEqual([`research_upload_reservations:${ACTOR_ID}`])
  })

  it('sweeps stale reservations on the reserve path, and a sweep failure does not block', async () => {
    sqlMock.mockRejectedValue(new Error('sweep exploded'))
    sqlOneMock.mockResolvedValueOnce(PLATFORM)
    presignUploadMock.mockResolvedValueOnce({
      url: 'https://storage.example/signed',
      expiresAt: new Date(Date.now() + 900_000),
      requiredHeaders: {},
    })

    // The sweep is housekeeping wired to a real code path, not a precondition:
    // it runs, and its failure never costs the operator their upload.
    await expect(reserveReportUpload(baseReserveInput())).resolves.toMatchObject({
      reservationId: RESERVATION_ID,
    })
    expect(sqlMock).toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// One upload, one identity
// ---------------------------------------------------------------------------

describe('finalizeReportUpload ownership', () => {
  const OTHER_ACTOR = '55555555-5555-4555-8555-555555555555'

  it('refuses a different authorised operator, and does not touch the reservation', async () => {
    sqlOneMock
      .mockResolvedValueOnce(null) // the ownership-scoped claim matches nothing
      .mockResolvedValueOnce({
        state: 'pending',
        upload_expires_at: new Date(Date.now() + 60_000),
        finalize_expires_at: new Date(Date.now() + 60_000),
        report_id: null,
        resolved_report_id: null,
        created_by: ACTOR_ID,
      })

    const failure = await finalizeReportUpload(
      baseFinalizeInput({ actorId: OTHER_ACTOR, actorEmail: 'other@onlinebusiness.com' }),
    ).catch((error) => error)

    expect(failure).toBeInstanceOf(UploadError)
    expect(failure).toMatchObject({ code: 'not_owner' })
    // The other operator is not named: someone who does not own this row has no
    // claim on knowing who does.
    expect(String((failure as UploadError).message)).not.toContain(ACTOR_ID)
    expect(intakeResearchReportMock).not.toHaveBeenCalled()
    // And the reservation is left alone — a stranger's failed attempt must not
    // be able to burn the owner's live reservation.
    expect(sqlMock).not.toHaveBeenCalledWith(
      expect.stringMatching(/SET state = 'failed'/),
      expect.anything(),
    )
  })

  it('scopes the claiming UPDATE to the reservation owner', async () => {
    sqlOneMock.mockResolvedValueOnce(buildReservationRow())
    primeMatchingObject()
    intakeResearchReportMock.mockResolvedValueOnce(intakeOutcome())
    sqlOneMock.mockResolvedValueOnce({ id: RESERVATION_ID })

    await finalizeReportUpload(baseFinalizeInput())

    expect(String(sqlOneMock.mock.calls[0]?.[0])).toMatch(/created_by = \$2/)
    expect(sqlOneMock.mock.calls[0]?.[1]).toEqual([RESERVATION_ID, ACTOR_ID])
  })
})

// ---------------------------------------------------------------------------
// Bounds before the read, and recovery after the commit
// ---------------------------------------------------------------------------

describe('finalizeReportUpload bounds and recovery', () => {
  it('refuses an object whose size storage will not state, before reading it', async () => {
    sqlOneMock.mockResolvedValueOnce(buildReservationRow())
    headObjectMock.mockResolvedValue({ exists: true, contentType: 'text/markdown' })

    await expect(finalizeReportUpload(baseFinalizeInput())).rejects.toMatchObject({
      code: 'object_mismatch',
    })
    // The head is the ONLY bound that exists before the whole object is read
    // into memory, so an unmeasured object is refused rather than read.
    expect(getObjectMock).not.toHaveBeenCalled()
    expect(intakeResearchReportMock).not.toHaveBeenCalled()
  })

  it('refuses an object whose type storage will not state', async () => {
    sqlOneMock.mockResolvedValueOnce(buildReservationRow())
    headObjectMock.mockResolvedValue({ exists: true, byteSize: BYTES.byteLength })

    // The signature does not pin content-type, so this check is the only thing
    // that makes the stored media type the reserved one. Absent is a mismatch.
    await expect(finalizeReportUpload(baseFinalizeInput())).rejects.toMatchObject({
      code: 'object_mismatch',
    })
    expect(getObjectMock).not.toHaveBeenCalled()
  })

  it('reconciles to finalized when a sweep marked the row failed mid-finalize', async () => {
    sqlOneMock.mockResolvedValueOnce(buildReservationRow())
    primeMatchingObject()
    intakeResearchReportMock.mockResolvedValueOnce(intakeOutcome({ reportId: 'report-7' }))
    sqlOneMock.mockResolvedValueOnce({ id: RESERVATION_ID }) // the reconciling settle

    await finalizeReportUpload(baseFinalizeInput())

    // The settling statement accepts a row the sweep already flipped, provided
    // it names no report — which is exactly why the sweep leaves report_id NULL.
    const settleSql = String(sqlOneMock.mock.calls[1]?.[0])
    expect(settleSql).toMatch(/SET state = \$2/)
    expect(settleSql).toMatch(/state = 'finalizing'/)
    expect(settleSql).toMatch(/state IN \('failed', 'expired'\) AND report_id IS NULL/)
    expect(settleSql).toMatch(/failure_reason = NULL/)
  })

  it('never records a failure once intake has committed the report', async () => {
    sqlOneMock.mockResolvedValueOnce(buildReservationRow())
    primeMatchingObject()
    intakeResearchReportMock.mockResolvedValueOnce(intakeOutcome({ reportId: 'report-8' }))
    sqlOneMock.mockResolvedValueOnce(null) // the settle matches nothing

    const failure = await finalizeReportUpload(baseFinalizeInput()).catch((error) => error)

    expect(failure).toMatchObject({ code: 'commit_failed' })
    // The report, its job, and its audit_log row exist. Writing state='failed'
    // here would produce a row asserting this upload failed while the report it
    // created sits in the database unreferenced by it.
    expect(sqlMock).not.toHaveBeenCalledWith(
      expect.stringMatching(/SET state = 'failed'/),
      expect.anything(),
    )
  })

  it('still records a failure when the bytes are refused before intake runs', async () => {
    sqlOneMock.mockResolvedValueOnce(buildReservationRow())
    headObjectMock.mockResolvedValue({ exists: false })

    await expect(finalizeReportUpload(baseFinalizeInput())).rejects.toMatchObject({
      code: 'object_missing',
    })
    expect(sqlMock).toHaveBeenCalledWith(
      expect.stringMatching(/SET state = 'failed'/),
      expect.arrayContaining([RESERVATION_ID]),
    )
  })
})

describe('sweepUploadReservations', () => {
  it('is bounded and states a hedge, not a diagnosis, about a stale finalize', async () => {
    sqlMock.mockResolvedValue([])

    await sweepUploadReservations()

    const [expiredSql] = sqlMock.mock.calls[0] ?? []
    const [staleSql] = sqlMock.mock.calls[1] ?? []
    // Bounded: this runs on an operator's reserve, so a long-neglected table
    // must not turn one reserve into an unbounded write.
    expect(String(expiredSql)).toMatch(/LIMIT \d+/)
    expect(String(staleSql)).toMatch(/LIMIT \d+/)
    // The sweep cannot abort a live finalize, so it cannot know one is dead.
    expect(String(staleSql)).toContain('has not reported an outcome')
    expect(String(staleSql)).toContain('reconciled to finalized')
    // And it never names a report, which is what leaves the row recoverable.
    expect(String(staleSql)).not.toMatch(/report_id\s*=/)
  })
})

// ---------------------------------------------------------------------------
// What a reservation is settled AS, per disposition
// ---------------------------------------------------------------------------

/**
 * The record has to say the same thing the operator was told.
 *
 * Every disposition used to settle 'finalized' with `report_id` set to whatever
 * intake returned. For `in_flight` that is the PRE-EXISTING report — a report
 * whose bytes are by definition not this reservation's `declared_sha256`, since
 * the exact-duplicate rule matches first when they are. So the row asserted that
 * an upload succeeded which the operator had just been told was discarded, and
 * "which upload produced report X" answered with two reservations for one
 * report, one of which contributed no bytes.
 *
 * These assertions are deliberately mutation-sensitive about `report_id`: they
 * pin the exact settle parameters, so pointing a discarded reservation at a
 * report again fails here rather than passing as "some settle happened".
 */
describe('finalizeReportUpload settlement, by disposition', () => {
  /** The settle statement's bound parameters: [id, state, disposition, reportId, resolvedReportId, discardReason]. */
  async function settleParams(outcomeOverrides: Record<string, unknown>) {
    sqlOneMock.mockResolvedValueOnce(buildReservationRow())
    primeMatchingObject()
    intakeResearchReportMock.mockResolvedValueOnce(intakeOutcome(outcomeOverrides))
    sqlOneMock.mockResolvedValueOnce({ id: RESERVATION_ID })
    await finalizeReportUpload(baseFinalizeInput())
    return sqlOneMock.mock.calls[1]?.[1] as unknown[]
  }

  it('settles in_flight as discarded, naming NO report it produced', async () => {
    const params = await settleParams({
      reportId: 'report-other',
      jobId: 'job-other',
      disposition: 'in_flight',
      duplicate: true,
    })

    const [id, state, disposition, reportId, resolvedReportId, discardReason] = params
    expect(id).toBe(RESERVATION_ID)
    expect(state).toBe('discarded')
    expect(disposition).toBe('in_flight')
    // The defect, stated as an assertion: these bytes did not produce that
    // report and the row may not say they did.
    expect(reportId).toBeNull()
    // The resolution is still recorded — under a name that cannot be misread as
    // authorship, which is what 0014's `resolved_report_id` exists for.
    expect(resolvedReportId).toBe('report-other')
    expect(String(discardReason)).toContain('Nothing was recorded from this upload')
    // And it is not dressed as a fault: nothing went wrong.
    expect(String(discardReason)).toContain('Not a failure')
  })

  it.each([
    ['exact_duplicate', 'duplicate'],
    ['create', 'create'],
    ['replacement', 'replace'],
    ['quarantine', 'quarantine'],
  ] as const)(
    'settles %s as finalized against the report intake returned',
    async (_name, disposition) => {
      const params = await settleParams({ reportId: 'report-here', disposition })

      const [, state, recorded, reportId, resolvedReportId, discardReason] = params
      expect(state).toBe('finalized')
      expect(recorded).toBe(disposition)
      expect(reportId).toBe('report-here')
      // 0014 permits `resolved_report_id` only on a discard, so a finalized row
      // must leave it (and the discard reason) alone.
      expect(resolvedReportId).toBeNull()
      expect(discardReason).toBeNull()
    },
  )

  it('records which disposition settled the reservation, on every path', async () => {
    for (const disposition of ['create', 'duplicate', 'in_flight', 'quarantine', 'replace']) {
      sqlOneMock.mockReset()
      intakeResearchReportMock.mockReset()
      const params = await settleParams({ disposition })
      // 0014 constrains `disposition` to intake's own five names, so an outcome
      // this function cannot classify would violate the schema rather than settle
      // silently.
      expect(params[2]).toBe(disposition)
    }
  })
})

// ---------------------------------------------------------------------------
// The upload window and the finalize deadline are not the same instant
// ---------------------------------------------------------------------------

describe('reserveReportUpload deadlines', () => {
  it('signs for the upload TTL only, and gives the reservation a longer finalize deadline', async () => {
    sqlOneMock.mockResolvedValueOnce(PLATFORM)
    presignUploadMock.mockResolvedValueOnce({
      url: 'https://storage.example/signed',
      expiresAt: new Date(Date.now() + 900_000),
      requiredHeaders: {},
    })

    const reserved = await reserveReportUpload(baseReserveInput())

    // The signature's lifetime is how long the evidence bucket stays writable,
    // so the grace must not reach it.
    expect(presignUploadMock).toHaveBeenCalledWith(
      expect.objectContaining({ expiresInSeconds: uploadReservationTtlSeconds() }),
    )
    expect(reserved.finalizeExpiresAt.getTime()).toBe(
      reserved.uploadExpiresAt.getTime() + finalizeGraceSeconds() * 1000,
    )
    expect(reserved.finalizeExpiresAt.getTime()).toBeGreaterThan(
      reserved.uploadExpiresAt.getTime(),
    )
  })

  it('persists both instants on the row, in order', async () => {
    sqlOneMock.mockResolvedValueOnce(PLATFORM)
    presignUploadMock.mockResolvedValueOnce({
      url: 'https://storage.example/signed',
      expiresAt: new Date(Date.now() + 900_000),
      requiredHeaders: {},
    })

    await reserveReportUpload(baseReserveInput())

    const insert = clientQueryMock.mock.calls.find((call) =>
      String(call[0]).includes('INSERT INTO research_upload_reservations'),
    )
    expect(String(insert?.[0])).toContain('upload_expires_at, finalize_expires_at')
    const params = insert?.[1] as unknown[]
    const uploadExpiresAt = params[14] as Date
    const finalizeExpiresAt = params[15] as Date
    expect(uploadExpiresAt.getTime()).toBeLessThan(finalizeExpiresAt.getTime())
  })
})

describe('finalizeReportUpload after the URL has died', () => {
  it('finalizes a fully uploaded object during the grace, because the bytes are re-verified', async () => {
    // The reachable case the whole grace exists for: a 32 MB transfer that used
    // its window. The URL is dead, so the staging object can no longer be
    // written — and finalize re-derives size, media type and SHA-256 from it and
    // trusts nothing the client says, so a late finalize is verifying frozen
    // bytes rather than accepting a late claim.
    sqlOneMock.mockResolvedValueOnce(
      buildReservationRow({
        upload_expires_at: new Date(Date.now() - 120_000),
        finalize_expires_at: new Date(Date.now() + 120_000),
      }),
    )
    primeMatchingObject()
    intakeResearchReportMock.mockResolvedValueOnce(intakeOutcome({ reportId: 'report-late' }))
    sqlOneMock.mockResolvedValueOnce({ id: RESERVATION_ID })

    const outcome = await finalizeReportUpload(baseFinalizeInput())

    expect(outcome.reportId).toBe('report-late')
    expect(intakeResearchReportMock).toHaveBeenCalledTimes(1)
  })

  it('refuses once the finalization deadline itself has passed, and says which bound applied', async () => {
    // The claim's condition is `finalize_expires_at > now()`, so the database
    // decides this; the read below is only the explanation.
    sqlOneMock.mockResolvedValueOnce(null)
    sqlOneMock.mockResolvedValueOnce({
      state: 'pending',
      upload_expires_at: new Date('2026-08-06T10:00:00.000Z'),
      finalize_expires_at: new Date('2026-08-06T10:10:00.000Z'),
      report_id: null,
      resolved_report_id: null,
      created_by: ACTOR_ID,
    })

    const failure = await finalizeReportUpload(baseFinalizeInput()).catch((error) => error)

    expect(failure).toMatchObject({ code: 'not_claimable' })
    const message = String((failure as UploadError).message)
    // Naming only "the reservation expired" would send an operator to the wrong
    // bound, now that there are two.
    expect(message).toContain('finalization deadline')
    expect(message).toContain('2026-08-06T10:00:00.000Z')
    expect(message).toContain('2026-08-06T10:10:00.000Z')
    expect(intakeResearchReportMock).not.toHaveBeenCalled()
  })

  it('explains an already-discarded reservation as settled, not as a failure', async () => {
    sqlOneMock.mockResolvedValueOnce(null)
    sqlOneMock.mockResolvedValueOnce({
      state: 'discarded',
      upload_expires_at: new Date(),
      finalize_expires_at: new Date(),
      report_id: null,
      resolved_report_id: 'report-other',
      created_by: ACTOR_ID,
    })

    const failure = await finalizeReportUpload(baseFinalizeInput()).catch((error) => error)

    expect(failure).toMatchObject({ code: 'not_claimable' })
    expect(String((failure as UploadError).message)).toContain('discarded the bytes')
    expect(intakeResearchReportMock).not.toHaveBeenCalled()
  })
})

describe('sweepUploadReservations deadlines', () => {
  it('expires on the finalization deadline, never on the URL expiry', async () => {
    sqlMock.mockResolvedValue([])

    await sweepUploadReservations()

    const expiredSql = String(sqlMock.mock.calls[0]?.[0])
    expect(expiredSql).toContain('finalize_expires_at <= now()')
    // Sweeping on the URL's expiry would re-create the defect from the
    // housekeeping side: a reservation whose grace is still open is not over.
    expect(expiredSql).not.toContain('upload_expires_at')
  })
})
