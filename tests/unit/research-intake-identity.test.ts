/**
 * Deep Research intake identity and reconciliation (SPEC.md §8.3).
 *
 * §8.3 names four identity rules, and this file is the statement of all four:
 *
 *   1. the same run resubmitting the same checksum is a successful no-op;
 *   2. the same checksum under a different run or platform is quarantined for
 *      identity review;
 *   3. the same run with a different checksum requires an explicit replacement,
 *      and the report it replaces survives untouched; and
 *   4. an upload arriving while that run already has work outstanding returns
 *      the existing job rather than creating a second one.
 *
 * Two things are asserted throughout and are the reason the file exists:
 *
 *   * **Nothing is destroyed.** No test here permits a DELETE, an overwrite of
 *     a stored object, or a rewrite of a prior report's checksum or keys.
 *     Supersession is additive.
 *   * **Quarantine is written, not merely representable.** 0007 has had
 *     'quarantined' in its CHECK constraint since the beginning with no code
 *     path able to write it, which is indistinguishable from not having it. The
 *     tests below fail if the state stops being reachable.
 *
 * The database and storage are mocked. A green run is not evidence that Neon or
 * R2 behave this way — it is evidence that this code asks them to.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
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

const { putObjectMock, headObjectMock } = vi.hoisted(() => ({
  putObjectMock: vi.fn(),
  headObjectMock: vi.fn(),
}))
vi.mock('../../src/lib/storage', () => ({
  getReportStorage: () => ({
    putObject: putObjectMock,
    headObject: headObjectMock,
  }),
}))

import {
  IntakeError,
  intakeResearchReport,
  resolveReportIdentity,
  type IdentityCandidate,
} from '../../src/lib/research/intake'
import { DEEP_RESEARCH_PROMPT_VERSION } from '../../src/lib/research/prompt'

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')
const MIGRATION = readFileSync(
  path.join(REPO_ROOT, 'migrations/0012_research_report_identity.sql'),
  'utf8',
)

const PLATFORM = {
  id: '11111111-1111-4111-8111-111111111111',
  slug: 'example-agent',
  name: 'Example Agent',
}
const OTHER_PLATFORM_ID = '11111111-1111-4111-8111-1111111111ff'
const RUN_A = '22222222-2222-4222-8222-222222222222'
const RUN_B = '22222222-2222-4222-8222-2222222222bb'
const ACTOR_ID = '33333333-3333-4333-8333-333333333333'

const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)

function candidate(overrides: Partial<IdentityCandidate> = {}): IdentityCandidate {
  return {
    id: 'report-existing',
    jobId: 'job-existing',
    platformId: PLATFORM.id,
    researchRunId: RUN_A,
    contentSha256: SHA_A,
    intakeState: 'pending',
    supersededAt: null,
    jobStatus: 'pending',
    originalStorageKey: 'reports/2026/08/a.md',
    normalizedStorageKey: 'reports/2026/08/a.normalized.txt',
    ...overrides,
  }
}

function resolve(
  overrides: {
    candidates?: IdentityCandidate[]
    researchRunId?: string
    platformId?: string
    contentSha256?: string
    replacePrevious?: boolean
  } = {},
) {
  return resolveReportIdentity({
    researchRunId: overrides.researchRunId ?? RUN_A,
    platformId: overrides.platformId ?? PLATFORM.id,
    contentSha256: overrides.contentSha256 ?? SHA_A,
    replacePrevious: overrides.replacePrevious ?? false,
    candidates: overrides.candidates ?? [],
  })
}

// ---------------------------------------------------------------------------
// The rule, stated purely
// ---------------------------------------------------------------------------

describe('resolveReportIdentity', () => {
  it('creates when the run and the checksum are both new', () => {
    expect(resolve().kind).toBe('create')
  })

  it('is a no-op for the same run resubmitting the same checksum', () => {
    const existing = candidate()
    const decision = resolve({ candidates: [existing] })

    expect(decision.kind).toBe('duplicate')
    if (decision.kind !== 'duplicate') throw new Error('unreachable')
    expect(decision.report.id).toBe(existing.id)
    expect(decision.report.jobId).toBe(existing.jobId)
  })

  it('is still a no-op when the run resubmits bytes it has since superseded', () => {
    // Idempotency does not resurrect: the existing report is returned exactly as
    // it stands, superseded, rather than becoming current again by resubmission.
    const decision = resolve({
      candidates: [candidate({ supersededAt: new Date('2026-08-05T00:00:00Z') })],
    })

    expect(decision.kind).toBe('duplicate')
    if (decision.kind !== 'duplicate') throw new Error('unreachable')
    expect(decision.report.supersededAt).not.toBeNull()
  })

  it('refuses when the same run and checksum are already recorded against another platform', () => {
    // (research_run_id, content_sha256) is unique, so a second row cannot exist.
    // Returning the other platform's report would attribute this submission to a
    // platform the operator did not choose.
    const decision = resolve({
      candidates: [candidate({ platformId: OTHER_PLATFORM_ID })],
    })

    expect(decision.kind).toBe('refuse')
    if (decision.kind !== 'refuse') throw new Error('unreachable')
    expect(decision.code).toBe('identity_conflict')
  })

  it('quarantines the same checksum arriving under a different run', () => {
    const first = candidate({ researchRunId: RUN_B, id: 'report-first' })
    const decision = resolve({ researchRunId: RUN_A, candidates: [first] })

    expect(decision.kind).toBe('quarantine')
    if (decision.kind !== 'quarantine') throw new Error('unreachable')
    expect(decision.firstSeen.id).toBe('report-first')
    expect(decision.reason).toMatch(/checksum|bytes/i)
    expect(decision.reason).toContain(RUN_B)
    expect(decision.warnings.join(' ')).toMatch(/identity review/i)
  })

  it('quarantines the same checksum arriving under a different platform', () => {
    const decision = resolve({
      researchRunId: RUN_A,
      platformId: PLATFORM.id,
      candidates: [
        candidate({ researchRunId: RUN_B, platformId: OTHER_PLATFORM_ID, id: 'report-first' }),
      ],
    })

    expect(decision.kind).toBe('quarantine')
  })

  it('quarantines even when the prior sighting was itself quarantined', () => {
    // Otherwise the second duplicate of a held report would sail through.
    const decision = resolve({
      candidates: [
        candidate({ researchRunId: RUN_B, intakeState: 'quarantined', jobStatus: 'cancelled' }),
      ],
    })

    expect(decision.kind).toBe('quarantine')
  })

  it('prefers quarantine over replacement when both signals are present', () => {
    // The bytes were seen elsewhere AND this run has a current report. Holding
    // is the safe reading: a report whose identity is in question must not be
    // allowed to supersede a report whose identity is not.
    const decision = resolve({
      researchRunId: RUN_A,
      contentSha256: SHA_A,
      replacePrevious: true,
      candidates: [
        candidate({ id: 'elsewhere', researchRunId: RUN_B, contentSha256: SHA_A }),
        candidate({ id: 'current-for-run-a', researchRunId: RUN_A, contentSha256: SHA_B }),
      ],
    })

    expect(decision.kind).toBe('quarantine')
  })

  it('returns the outstanding job when the run already has pending work', () => {
    const decision = resolve({
      contentSha256: SHA_B,
      candidates: [candidate({ contentSha256: SHA_A, jobStatus: 'pending' })],
    })

    expect(decision.kind).toBe('in_flight')
    if (decision.kind !== 'in_flight') throw new Error('unreachable')
    expect(decision.report.jobId).toBe('job-existing')
  })

  it.each(['pending', 'leased', 'submitted'])(
    'treats a %s job as work still outstanding',
    (jobStatus) => {
      const decision = resolve({
        contentSha256: SHA_B,
        candidates: [candidate({ contentSha256: SHA_A, jobStatus })],
      })
      expect(decision.kind).toBe('in_flight')
    },
  )

  it('returns the outstanding job even when a replacement was explicitly requested', () => {
    // An explicit replacement is not permission to replace a report a worker is
    // holding. The operator is told what is outstanding instead.
    const decision = resolve({
      contentSha256: SHA_B,
      replacePrevious: true,
      candidates: [candidate({ contentSha256: SHA_A, jobStatus: 'leased' })],
    })

    expect(decision.kind).toBe('in_flight')
  })

  it.each(['succeeded', 'cancelled', 'dead_letter'])(
    'does not treat a %s job as outstanding work',
    (jobStatus) => {
      const decision = resolve({
        contentSha256: SHA_B,
        candidates: [candidate({ contentSha256: SHA_A, jobStatus })],
      })
      expect(decision.kind).not.toBe('in_flight')
    },
  )

  it('refuses a different checksum for the same run unless replacement is explicit', () => {
    const decision = resolve({
      contentSha256: SHA_B,
      replacePrevious: false,
      candidates: [candidate({ contentSha256: SHA_A, jobStatus: 'dead_letter' })],
    })

    expect(decision.kind).toBe('refuse')
    if (decision.kind !== 'refuse') throw new Error('unreachable')
    expect(decision.code).toBe('replacement_required')
    expect(decision.message).toMatch(/replace/i)
  })

  it('replaces when the operator asked for it explicitly', () => {
    const current = candidate({ contentSha256: SHA_A, jobStatus: 'dead_letter' })
    const decision = resolve({
      contentSha256: SHA_B,
      replacePrevious: true,
      candidates: [current],
    })

    expect(decision.kind).toBe('replace')
    if (decision.kind !== 'replace') throw new Error('unreachable')
    expect(decision.supersedes.id).toBe(current.id)
    expect(decision.warnings.join(' ')).toContain(current.id)
  })

  it('ignores superseded, quarantined and rejected reports when finding the current one', () => {
    // A run whose only reports are inert has no current report, so a new
    // checksum is a plain creation and needs no replacement ceremony.
    const decision = resolve({
      contentSha256: SHA_B,
      candidates: [
        candidate({ id: 'old', contentSha256: 'c'.repeat(64), supersededAt: new Date() }),
        candidate({ id: 'held', contentSha256: 'd'.repeat(64), intakeState: 'quarantined' }),
        candidate({ id: 'gone', contentSha256: 'e'.repeat(64), intakeState: 'rejected' }),
      ],
    })

    expect(decision.kind).toBe('create')
  })
})

// ---------------------------------------------------------------------------
// The rule, as intake applies it
// ---------------------------------------------------------------------------

const MARKDOWN = [
  '# Example Agent — Deep Research',
  '',
  'The Pro plan costs 20 USD per month ([pricing](https://example.com/pricing)).',
  '',
  'Research complete.',
].join('\n')

const OTHER_MARKDOWN = [
  '# Example Agent — Deep Research (corrected)',
  '',
  'The Pro plan costs 25 USD per month ([pricing](https://example.com/pricing)).',
  '',
  'Research complete.',
].join('\n')

function baseInput(overrides: Record<string, unknown> = {}) {
  return {
    platformId: PLATFORM.id,
    researchRunId: RUN_A,
    promptVersion: DEEP_RESEARCH_PROMPT_VERSION,
    reportDate: '2026-08-05',
    mode: 'hermes_job' as const,
    declaredContentType: 'text/markdown',
    originalFilename: 'example-agent.md',
    body: Buffer.from(MARKDOWN, 'utf8'),
    operatorCitationUrls: [],
    referenceUrl: null,
    notes: null,
    complete: true,
    actorId: ACTOR_ID,
    actorEmail: 'mike@onlinebusiness.com',
    ...overrides,
  }
}

/** Rows the identity probe returns, in and out of the transaction. */
function primeCandidates(rows: Record<string, unknown>[]): void {
  sqlOneMock.mockResolvedValue(PLATFORM)
  sqlMock.mockResolvedValue(rows)

  clientQuery.mockImplementation(async (text: string) => {
    if (/FROM research_reports/i.test(text) && /FOR UPDATE/i.test(text)) {
      return { rows }
    }
    if (/INSERT INTO jobs/i.test(text)) return { rows: [{ id: 'job-new' }] }
    if (/INSERT INTO research_reports/i.test(text)) return { rows: [{ id: 'report-new' }] }
    return { rows: [] }
  })

  putObjectMock.mockResolvedValue({ key: 'k', sha256: 'x', byteSize: 1 })
  headObjectMock.mockResolvedValue({ exists: false })
}

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 'report-existing',
    job_id: 'job-existing',
    platform_id: PLATFORM.id,
    research_run_id: RUN_A,
    content_sha256: SHA_A,
    intake_state: 'pending',
    superseded_at: null,
    job_status: 'pending',
    original_storage_key: 'reports/2026/08/a.md',
    normalized_storage_key: 'reports/2026/08/a.normalized.txt',
    ...overrides,
  }
}

/** Every statement executed inside the transaction, in order. */
function statements(): string[] {
  return clientQuery.mock.calls.map((call) => String(call[0]))
}

function statementFor(pattern: RegExp): [string, unknown[]] {
  const call = clientQuery.mock.calls.find((c) => pattern.test(String(c[0])))
  if (!call) throw new Error(`no statement matching ${pattern}`)
  return [String(call[0]), (call[1] ?? []) as unknown[]]
}

beforeEach(() => {
  sqlMock.mockReset()
  sqlOneMock.mockReset()
  clientQuery.mockReset()
  putObjectMock.mockReset()
  headObjectMock.mockReset()
  transactionMock.mockReset()
  transactionMock.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) =>
    fn({ query: clientQuery }),
  )
})

describe('intakeResearchReport — identity', () => {
  it('returns the existing import, writing nothing, for the same run and bytes', async () => {
    // The digest is computed from the body, so the candidate row has to carry
    // the digest of MARKDOWN rather than a placeholder.
    const { createHash } = await import('node:crypto')
    const sha = createHash('sha256').update(Buffer.from(MARKDOWN, 'utf8')).digest('hex')
    primeCandidates([row({ content_sha256: sha })])

    const outcome = await intakeResearchReport(baseInput())

    expect(outcome.disposition).toBe('duplicate')
    expect(outcome.duplicate).toBe(true)
    expect(outcome.reportId).toBe('report-existing')
    expect(outcome.jobId).toBe('job-existing')
    expect(putObjectMock).not.toHaveBeenCalled()
    expect(transactionMock).not.toHaveBeenCalled()
  })

  it('returns the outstanding job instead of queuing a second one', async () => {
    primeCandidates([row({ content_sha256: SHA_A, job_status: 'leased' })])

    const outcome = await intakeResearchReport(
      baseInput({ body: Buffer.from(OTHER_MARKDOWN, 'utf8') }),
    )

    expect(outcome.disposition).toBe('in_flight')
    expect(outcome.jobId).toBe('job-existing')
    expect(outcome.reportId).toBe('report-existing')
    // The whole point: no second job, and no bytes written for one.
    expect(transactionMock).not.toHaveBeenCalled()
    expect(putObjectMock).not.toHaveBeenCalled()
    expect(statements().filter((s) => /INSERT INTO jobs/i.test(s))).toHaveLength(0)
  })

  it('refuses a new checksum for a settled run until replacement is explicit', async () => {
    primeCandidates([row({ content_sha256: SHA_A, job_status: 'dead_letter' })])

    // An IntakeError, not a leaked driver error: the operator gets the refusal
    // the rule states, and the admin action has a code it can render.
    await expect(
      intakeResearchReport(baseInput({ body: Buffer.from(OTHER_MARKDOWN, 'utf8') })),
    ).rejects.toBeInstanceOf(IntakeError)
    await expect(
      intakeResearchReport(baseInput({ body: Buffer.from(OTHER_MARKDOWN, 'utf8') })),
    ).rejects.toMatchObject({ code: 'replacement_required' })

    expect(putObjectMock).not.toHaveBeenCalled()
    expect(transactionMock).not.toHaveBeenCalled()
  })

  it('quarantines a cross-run duplicate, with a reason, and queues no work for it', async () => {
    primeCandidates([row({ research_run_id: RUN_B, content_sha256: SHA_A })])

    const { createHash } = await import('node:crypto')
    const sha = createHash('sha256').update(Buffer.from(MARKDOWN, 'utf8')).digest('hex')
    primeCandidates([row({ research_run_id: RUN_B, content_sha256: sha })])

    const outcome = await intakeResearchReport(baseInput())

    expect(outcome.disposition).toBe('quarantine')
    expect(outcome.intakeState).toBe('quarantined')
    expect(outcome.quarantineReason).toBeTruthy()
    expect(outcome.identityWarnings.length).toBeGreaterThan(0)

    // The row is written — a hold nobody can see is not a hold.
    const [reportSql, reportParams] = statementFor(/INSERT INTO research_reports/i)
    expect(reportSql).toMatch(/quarantine_reason/)
    expect(reportParams).toContain('quarantined')

    // ...and its job is created dead, so leasing is not the only thing standing
    // between a suspicious duplicate and an extraction run.
    const [jobSql, jobParams] = statementFor(/INSERT INTO jobs/i)
    expect(jobSql).toMatch(/status/)
    expect(jobParams).toContain('cancelled')

    // Nothing was approved, published, or superseded by a held report.
    expect(statements().some((s) => /UPDATE research_reports/i.test(s))).toBe(false)
    expect(statements().some((s) => /INSERT INTO claims/i.test(s))).toBe(false)
  })

  it('supersedes additively on an explicit replacement and destroys nothing', async () => {
    primeCandidates([row({ content_sha256: SHA_A, job_status: 'dead_letter' })])

    const outcome = await intakeResearchReport(
      baseInput({ body: Buffer.from(OTHER_MARKDOWN, 'utf8'), replacePrevious: true }),
    )

    expect(outcome.disposition).toBe('replace')
    expect(outcome.supersededReportId).toBe('report-existing')

    const [supersedeSql, supersedeParams] = statementFor(/UPDATE research_reports/i)
    expect(supersedeSql).toMatch(/superseded_by_report_id/)
    expect(supersedeSql).toMatch(/superseded_at/)
    // The prior report's evidence is untouched: no key, digest, or state rewrite.
    expect(supersedeSql).not.toMatch(/original_storage_key\s*=/)
    expect(supersedeSql).not.toMatch(/normalized_storage_key\s*=/)
    expect(supersedeSql).not.toMatch(/content_sha256\s*=/)
    expect(supersedeSql).not.toMatch(/intake_state\s*=/)
    expect(supersedeParams).toContain('report-existing')

    // Nothing is ever deleted.
    expect(statements().some((s) => /\bDELETE\b/i.test(s))).toBe(false)

    // The new report records what it replaced, and is the only one advancing.
    const [reportSql] = statementFor(/INSERT INTO research_reports/i)
    expect(reportSql).toMatch(/replaces_report_id/)

    // The supersession is auditable.
    const [auditSql, auditParams] = statementFor(/INSERT INTO audit_log/i)
    expect(auditSql).toMatch(/audit_log/)
    expect(JSON.stringify(auditParams)).toContain('report-existing')
  })

  it('re-resolves identity under lock inside the transaction', async () => {
    primeCandidates([])

    await intakeResearchReport(baseInput())

    const locked = statements().find(
      (s) => /FROM research_reports/i.test(s) && /FOR UPDATE/i.test(s),
    )
    expect(locked).toBeTruthy()
    // Checksum-scoped serialisation, so two runs uploading identical bytes at the
    // same moment cannot both conclude the bytes are new.
    expect(statements().some((s) => /pg_advisory_xact_lock/i.test(s))).toBe(true)
  })

  it('lets the unique index settle a race rather than reporting a commit failure', async () => {
    primeCandidates([])

    let attempted = false
    clientQuery.mockImplementation(async (text: string) => {
      if (/FROM research_reports/i.test(text) && /FOR UPDATE/i.test(text)) {
        // Second read (after the violation) sees the row the winner committed.
        return { rows: attempted ? [row({ content_sha256: 'ignored' })] : [] }
      }
      if (/INSERT INTO jobs/i.test(text)) return { rows: [{ id: 'job-new' }] }
      if (/INSERT INTO research_reports/i.test(text)) {
        attempted = true
        const error: Error & { code?: string; constraint?: string } = new Error(
          'duplicate key value violates unique constraint',
        )
        error.code = '23505'
        error.constraint = 'research_reports_run_checksum_key'
        throw error
      }
      return { rows: [] }
    })
    sqlOneMock.mockResolvedValue(PLATFORM)
    sqlMock.mockResolvedValue([])

    const outcome = await intakeResearchReport(baseInput())

    expect(outcome.disposition).toBe('duplicate')
    expect(outcome.reportId).toBe('report-existing')
  })

  it('reports a lost replacement race as a conflict, not as a commit failure', async () => {
    primeCandidates([row({ content_sha256: SHA_A, job_status: 'dead_letter' })])

    clientQuery.mockImplementation(async (text: string) => {
      if (/FROM research_reports/i.test(text) && /FOR UPDATE/i.test(text)) {
        return { rows: [row({ content_sha256: SHA_A, job_status: 'dead_letter' })] }
      }
      if (/INSERT INTO jobs/i.test(text)) return { rows: [{ id: 'job-new' }] }
      if (/INSERT INTO research_reports/i.test(text)) {
        const error: Error & { code?: string; constraint?: string } = new Error(
          'duplicate key value violates unique constraint',
        )
        error.code = '23505'
        error.constraint = 'research_reports_current_run_key'
        throw error
      }
      return { rows: [] }
    })

    await expect(
      intakeResearchReport(
        baseInput({ body: Buffer.from(OTHER_MARKDOWN, 'utf8'), replacePrevious: true }),
      ),
    ).rejects.toMatchObject({ code: 'replacement_conflict' })
  })
})

// ---------------------------------------------------------------------------
// The schema is the arbiter, not the application
// ---------------------------------------------------------------------------

describe('migrations/0012_research_report_identity.sql', () => {
  it('makes one current report per run a uniqueness rule, not a convention', () => {
    expect(MIGRATION).toMatch(
      /CREATE UNIQUE INDEX research_reports_current_run_key[\s\S]*?research_run_id/,
    )
    expect(MIGRATION).toMatch(/WHERE superseded_at IS NULL/)
    expect(MIGRATION).toMatch(/intake_state NOT IN \('quarantined', 'rejected'\)/)
  })

  it('makes a quarantine without a stated reason impossible', () => {
    expect(MIGRATION).toMatch(
      /CHECK \(intake_state <> 'quarantined' OR quarantine_reason IS NOT NULL\)/,
    )
  })

  it('pairs the supersession pointer with its timestamp', () => {
    expect(MIGRATION).toMatch(
      /CHECK \(\(superseded_by_report_id IS NULL\) = \(superseded_at IS NULL\)\)/,
    )
  })

  it('gives claims a report lineage that cannot be deleted out from under them', () => {
    expect(MIGRATION).toMatch(/ALTER TABLE claims[\s\S]*?ADD COLUMN research_report_id UUID/)
    expect(MIGRATION).toMatch(
      /ADD COLUMN research_report_id UUID[\s\S]*?REFERENCES research_reports \(id\) ON DELETE RESTRICT/,
    )
  })

  it('never deletes a report', () => {
    expect(MIGRATION).not.toMatch(/DELETE FROM/i)
    expect(MIGRATION).not.toMatch(/DROP TABLE/i)
  })
})

// ---------------------------------------------------------------------------
// A quarantined report is inert everywhere downstream
// ---------------------------------------------------------------------------

describe('quarantine fails closed downstream', () => {
  const READ = (relative: string) =>
    readFileSync(path.join(REPO_ROOT, relative), 'utf8')

  it('is excluded from packet leasing along with superseded reports', () => {
    const processing = READ('src/lib/research/processing.ts')
    // Leasing selects an allow-list of states, so quarantined can never appear.
    expect(processing).toMatch(/rr\.intake_state IN \('pending', 'repair_required'\)/)
    // ...and a superseded report is not the one that may advance.
    expect(processing).toMatch(/rr\.superseded_at IS NULL/)
  })

  it('is refused by result ingestion', () => {
    const processing = READ('src/lib/research/processing.ts')
    expect(processing).toMatch(/quarantined/)
  })

  it('is refused by claim import and by claim approval', () => {
    const review = READ('src/lib/evidence/review.ts')
    expect(review).toMatch(/quarantined/)
    expect(review).toMatch(/research_report_id/)
  })

  it('is withheld by the publication gate that voice and the site share', () => {
    const publication = READ('src/lib/evidence/publication.ts')
    expect(publication).toMatch(/research_reports/)
    expect(publication).toMatch(/quarantined/)
  })
})
