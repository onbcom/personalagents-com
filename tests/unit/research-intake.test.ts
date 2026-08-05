/**
 * Deep Research intake tests.
 *
 * The two properties this file exists to hold:
 *
 *   1. Nothing reaches R2 or Neon until every piece of the submission has been
 *      validated. Each rejection test asserts that `putObject` was never called
 *      and no transaction was opened — a validation error that has already
 *      written an object is a validation error that leaked.
 *   2. A report and its processing job are committed together or not at all,
 *      and neither is publishable. There is no code path here that creates a
 *      claim, approves anything, or touches a public surface.
 *
 * The database and storage are mocked. Nothing here needs Postgres or R2 to be
 * true — which is also why a green run is not evidence that the live adapters
 * work against real infrastructure.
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

import { IntakeError, intakeResearchReport } from '../../src/lib/research/intake'
import { extractCitationUrls } from '../../src/lib/research/citations'
import {
  DEEP_RESEARCH_PROMPT_VERSION,
  renderDeepResearchPrompt,
} from '../../src/lib/research/prompt'

const PLATFORM = {
  id: '11111111-1111-4111-8111-111111111111',
  slug: 'example-agent',
  name: 'Example Agent',
  homepage_url: 'https://example.com/',
}

const RUN_ID = '22222222-2222-4222-8222-222222222222'
const ACTOR_ID = '33333333-3333-4333-8333-333333333333'

const MARKDOWN = [
  '# Example Agent — Deep Research',
  '',
  'The Pro plan costs 20 USD per month ([pricing](https://example.com/pricing)).',
  '',
  'It supports persistent memory (<https://docs.example.com/memory>).',
  '',
  'Research complete.',
].join('\n')

function baseInput(overrides: Record<string, unknown> = {}) {
  return {
    platformId: PLATFORM.id,
    researchRunId: RUN_ID,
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

/** The happy-path database script: platform lookup, no duplicate, then inserts. */
function primeHappyPath(): void {
  // 1) platform lookup   2) duplicate lookup
  sqlOneMock.mockResolvedValueOnce(PLATFORM).mockResolvedValueOnce(null)

  clientQuery.mockImplementation(async (text: string) => {
    if (/INSERT INTO jobs/i.test(text)) {
      return { rows: [{ id: 'job-1' }] }
    }
    if (/INSERT INTO research_reports/i.test(text)) {
      return { rows: [{ id: 'report-1' }] }
    }
    return { rows: [] }
  })

  putObjectMock.mockImplementation(async ({ key, body, sha256 }: never) => ({
    key,
    sha256,
    byteSize: (body as unknown as Buffer).byteLength,
  }))
  headObjectMock.mockResolvedValue({ exists: false })
}

/** Every SQL statement executed inside the transaction, in order. */
function statements(): string[] {
  return clientQuery.mock.calls.map((call) => String(call[0]))
}

function assertNoSideEffects(): void {
  expect(putObjectMock).not.toHaveBeenCalled()
  expect(transactionMock).not.toHaveBeenCalled()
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
  sqlMock.mockResolvedValue([])
})

// ---------------------------------------------------------------------------
// The prompt
// ---------------------------------------------------------------------------

describe('the standardized Deep Research prompt', () => {
  const prompt = renderDeepResearchPrompt({
    platformName: PLATFORM.name,
    platformSlug: PLATFORM.slug,
    homepageUrl: PLATFORM.homepage_url,
    researchRunId: RUN_ID,
  })

  it('carries the run id and the platform it is about', () => {
    expect(prompt).toContain(RUN_ID)
    expect(prompt).toContain(PLATFORM.name)
    expect(prompt).toContain(PLATFORM.slug)
  })

  it('states the evidence rules the intake will enforce', () => {
    // The prompt is the only instruction the operator reads before running the
    // report. If it does not ask for citations, the intake's citation
    // requirement becomes a trap rather than a contract.
    expect(prompt.toLowerCase()).toContain('citation')
    expect(prompt.toLowerCase()).toContain('verbatim')
  })

  it('ends with a completeness marker so a truncated report is detectable', () => {
    expect(prompt).toContain('RESEARCH COMPLETE')
  })

  it('is a document for a person to paste, naming no API or SDK', () => {
    // IMPLEMENTATION-AMENDMENT-2026-08-05.md: the report is produced by Mike in
    // his own ChatGPT subscription. Nothing here may imply an automated call.
    const lowered = prompt.toLowerCase()
    for (const forbidden of ['api key', 'sdk', 'anthropic', 'openai.com/v1', 'curl ']) {
      expect(lowered).not.toContain(forbidden)
    }
  })
})

// ---------------------------------------------------------------------------
// Citation extraction
// ---------------------------------------------------------------------------

describe('citation extraction', () => {
  it('finds markdown links, autolinks, and bare URLs', () => {
    const urls = extractCitationUrls(MARKDOWN, 'text/markdown')
    expect(urls).toContain('https://example.com/pricing')
    expect(urls).toContain('https://docs.example.com/memory')
  })

  it('finds hrefs in an HTML export', () => {
    const html = '<p>See <a href="https://example.com/terms">terms</a>.</p>'
    expect(extractCitationUrls(html, 'text/html')).toEqual(['https://example.com/terms'])
  })

  it('drops non-http schemes rather than storing them as citations', () => {
    const text = 'See <a href="javascript:alert(1)">x</a> and file:///etc/passwd'
    expect(extractCitationUrls(text, 'text/html')).toEqual([])
  })

  it('deduplicates', () => {
    const text = 'a https://example.com/p b https://example.com/p'
    expect(extractCitationUrls(text, 'text/plain')).toEqual(['https://example.com/p'])
  })
})

// ---------------------------------------------------------------------------
// Validation happens before any side effect
// ---------------------------------------------------------------------------

describe('intake validation, before anything is written', () => {
  it('refuses a content type that is not on the allowlist', async () => {
    await expect(
      intakeResearchReport(baseInput({ declaredContentType: 'application/msword' })),
    ).rejects.toMatchObject({ code: 'unsupported_content_type' })
    assertNoSideEffects()
  })

  it('refuses PDF, naming it as unsupported in this path rather than half-importing it', async () => {
    // SPEC 8.3 admits PDF only when its citations survive extraction. Until the
    // isolated extractor exists, accepting one would store a report nothing can
    // read the citations out of.
    await expect(
      intakeResearchReport(baseInput({ declaredContentType: 'application/pdf' })),
    ).rejects.toMatchObject({ code: 'unsupported_content_type' })
    assertNoSideEffects()
  })

  it('refuses an empty report', async () => {
    await expect(
      intakeResearchReport(baseInput({ body: Buffer.alloc(0) })),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    assertNoSideEffects()
  })

  it('refuses a report past the size cap', async () => {
    const huge = Buffer.alloc(5 * 1024 * 1024, 0x61)
    await expect(
      intakeResearchReport(baseInput({ body: huge })),
    ).rejects.toMatchObject({ code: 'too_large' })
    assertNoSideEffects()
  })

  it('refuses a mode that is not one of the two permitted ones', async () => {
    await expect(
      intakeResearchReport(baseInput({ mode: 'anthropic_api' })),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    assertNoSideEffects()
  })

  it('refuses an operator-supplied citation URL that is not http(s)', async () => {
    await expect(
      intakeResearchReport(
        baseInput({ operatorCitationUrls: ['file:///etc/passwd'] }),
      ),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    assertNoSideEffects()
  })

  it('refuses a reference URL that is not http(s)', async () => {
    await expect(
      intakeResearchReport(baseInput({ referenceUrl: 'javascript:alert(1)' })),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    assertNoSideEffects()
  })

  it('refuses an unconfirmed report', async () => {
    await expect(
      intakeResearchReport(baseInput({ complete: false })),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    assertNoSideEffects()
  })

  it('refuses HTML carrying active content', async () => {
    const html = '<p><a href="https://example.com/x">x</a></p><script>fetch("/")</script>'
    await expect(
      intakeResearchReport(
        baseInput({ declaredContentType: 'text/html', body: Buffer.from(html, 'utf8') }),
      ),
    ).rejects.toMatchObject({ code: 'active_content' })
    assertNoSideEffects()
  })

  it('refuses a report with no citations at all', async () => {
    await expect(
      intakeResearchReport(
        baseInput({ body: Buffer.from('The Pro plan costs 20 USD.', 'utf8') }),
      ),
    ).rejects.toMatchObject({ code: 'no_citations' })
    assertNoSideEffects()
  })

  it('accepts a citation manifest supplied by the operator when the text has none', async () => {
    primeHappyPath()
    const outcome = await intakeResearchReport(
      baseInput({
        body: Buffer.from('The Pro plan costs 20 USD.', 'utf8'),
        operatorCitationUrls: ['https://example.com/pricing'],
      }),
    )
    expect(outcome.citationCount).toBe(1)
  })

  it('refuses a platform that does not exist, without writing an object', async () => {
    sqlOneMock.mockResolvedValueOnce(null)
    await expect(intakeResearchReport(baseInput())).rejects.toMatchObject({
      code: 'unknown_platform',
    })
    assertNoSideEffects()
  })

  it('refuses a platform id that is not a uuid before it reaches the database', async () => {
    await expect(
      intakeResearchReport(baseInput({ platformId: 'not-a-uuid' })),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    expect(sqlOneMock).not.toHaveBeenCalled()
    assertNoSideEffects()
  })
})

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

describe('a successful intake', () => {
  it('stores the original and the normalized text under content-addressed keys', async () => {
    primeHappyPath()
    const outcome = await intakeResearchReport(baseInput())

    const expected = createHash('sha256').update(MARKDOWN, 'utf8').digest('hex')
    expect(outcome.contentSha256).toBe(expected)
    expect(outcome.originalStorageKey).toContain(expected)
    expect(outcome.normalizedStorageKey).toContain(expected)

    // Content-addressed, so a retry after a failed commit rewrites identical
    // bytes to the same key instead of leaving a second orphan.
    expect(putObjectMock).toHaveBeenCalledTimes(2)
    for (const call of putObjectMock.mock.calls) {
      expect(String(call[0].key)).toMatch(/^reports\//)
    }
  })

  it('commits the job, its input, the report, and the audit row in one transaction', async () => {
    primeHappyPath()
    await intakeResearchReport(baseInput())

    expect(transactionMock).toHaveBeenCalledTimes(1)
    const executed = statements().join('\n')
    expect(executed).toMatch(/INSERT INTO jobs/i)
    expect(executed).toMatch(/INSERT INTO job_inputs/i)
    expect(executed).toMatch(/INSERT INTO research_reports/i)
    expect(executed).toMatch(/INSERT INTO audit_log/i)
  })

  it('queues the processing job pending, never leased or succeeded', async () => {
    primeHappyPath()
    await intakeResearchReport(baseInput())

    const jobInsert = statements().find((s) => /INSERT INTO jobs/i.test(s)) ?? ''
    expect(jobInsert).toMatch(/claim_extraction/)
    expect(jobInsert).not.toMatch(/leased/i)
    expect(jobInsert).not.toMatch(/succeeded/i)
  })

  it('publishes nothing: no claim, no source, no platform status change', async () => {
    primeHappyPath()
    await intakeResearchReport(baseInput())

    const executed = statements().join('\n')
    expect(executed).not.toMatch(/INSERT INTO claims/i)
    expect(executed).not.toMatch(/INSERT INTO sources/i)
    expect(executed).not.toMatch(/UPDATE platforms/i)
    expect(executed).not.toMatch(/profile_active_revisions/i)
  })

  it('records the intake as pending review rather than accepted', async () => {
    primeHappyPath()
    await intakeResearchReport(baseInput())

    const reportInsert =
      clientQuery.mock.calls.find((call) => /INSERT INTO research_reports/i.test(String(call[0]))) ??
      []
    expect(JSON.stringify(reportInsert[1])).toContain('pending')
  })

  it('retains both extracted and operator-supplied citations, deduplicated', async () => {
    primeHappyPath()
    const outcome = await intakeResearchReport(
      baseInput({
        operatorCitationUrls: [
          'https://example.com/pricing', // already in the text
          'https://example.com/terms', // new
        ],
      }),
    )
    expect(outcome.citationCount).toBe(3)
  })

  it('carries the chosen mode into the audit record', async () => {
    primeHappyPath()
    await intakeResearchReport(baseInput({ mode: 'manual' }))

    const audit =
      clientQuery.mock.calls.find((call) => /INSERT INTO audit_log/i.test(String(call[0]))) ?? []
    expect(JSON.stringify(audit[1])).toContain('manual')
  })

  it('returns the existing import when the same run resubmits the same bytes', async () => {
    // The duplicate is found by the identity probe, which reads every report
    // that could bear on this submission. research-intake-identity.test.ts
    // states the full rule; this asserts only that intake still short-circuits.
    sqlOneMock.mockResolvedValueOnce(PLATFORM)
    sqlMock.mockResolvedValueOnce([
      {
        id: 'report-existing',
        job_id: 'job-existing',
        platform_id: PLATFORM.id,
        research_run_id: RUN_ID,
        content_sha256: createHash('sha256').update(MARKDOWN, 'utf8').digest('hex'),
        intake_state: 'pending',
        superseded_at: null,
        job_status: 'pending',
        original_storage_key: 'reports/2026/08/x.md',
        normalized_storage_key: 'reports/2026/08/x.normalized.txt',
      },
    ])

    const outcome = await intakeResearchReport(baseInput())

    expect(outcome.duplicate).toBe(true)
    expect(outcome.reportId).toBe('report-existing')
    // A no-op is a no-op: nothing was rewritten and nothing was inserted.
    expect(putObjectMock).not.toHaveBeenCalled()
    expect(transactionMock).not.toHaveBeenCalled()
  })

  it('does not create a report when the commit fails', async () => {
    primeHappyPath()
    transactionMock.mockRejectedValueOnce(new Error('deadlock detected'))

    await expect(intakeResearchReport(baseInput())).rejects.toThrow(IntakeError)
    // The objects may exist — the adapter has no delete verb by design — but no
    // row references them, so a retry adopts the same content-addressed keys.
    expect(statements()).toEqual([])
  })
})
