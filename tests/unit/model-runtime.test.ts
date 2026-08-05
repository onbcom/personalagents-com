/**
 * Model runtime tests.
 *
 * These are the tests that matter most for governance: they assert that a result
 * without a source cannot be accepted, that a worker cannot complete a job on
 * its own authority, and that neither adapter mode has a synchronous model call
 * in it. The database is mocked — nothing here needs Postgres to be true.
 */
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

import { canonicalJson, payloadDigest } from '../../src/lib/model-runtime/canonical'
import { renderBriefMarkdown, resultTemplate } from '../../src/lib/model-runtime/manual'
import {
  JobError,
  enqueueJob,
  failJob,
  leaseNextJob,
  submitJobResult,
} from '../../src/lib/model-runtime/queue'
import {
  RESULT_SCHEMA_VERSION,
  ResearchResult,
  parseResearchResult,
} from '../../src/lib/model-runtime/schemas'
import { modelRuntime } from '../../src/lib/model-runtime'

beforeEach(() => {
  sqlMock.mockReset()
  sqlOneMock.mockReset()
  clientQuery.mockReset()
  // Reset the call count too, then restore the pass-through implementation:
  // several tests assert that no transaction was opened at all.
  transactionMock.mockReset()
  transactionMock.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) =>
    fn({ query: clientQuery }),
  )
  sqlMock.mockResolvedValue([])
})

const VALID_FINDING = {
  attribute: 'pricing.monthly_usd',
  statement: 'The Pro plan costs 20 USD per month.',
  sourceUrl: 'https://example.com/pricing',
  sourceType: 'vendor_pricing' as const,
  sourceExcerpt: 'Pro — $20 per month, billed monthly.',
  valueNumber: 20,
  unit: 'USD/month',
  validForDays: 90,
}

const VALID_RESULT = {
  schemaVersion: RESULT_SCHEMA_VERSION,
  platformSlug: 'example-agent',
  findings: [VALID_FINDING],
  unanswered: [],
}

const VALID_BRIEF = {
  platformSlug: 'example-agent',
  platformName: 'Example Agent',
  questions: ['What does the Pro plan cost?'],
  requiredAttributes: ['pricing.monthly_usd'],
  knownSourceUrls: [],
}

// ---------------------------------------------------------------------------
// Canonical digests
// ---------------------------------------------------------------------------

describe('canonical payload digest', () => {
  it('is independent of key insertion order', () => {
    const a = { b: 1, a: { z: true, y: [3, 2, 1] } }
    const b = { a: { y: [3, 2, 1], z: true }, b: 1 }
    expect(canonicalJson(a)).toBe(canonicalJson(b))
    expect(payloadDigest(a)).toBe(payloadDigest(b))
  })

  it('preserves array order, because array order is data', () => {
    expect(payloadDigest([1, 2])).not.toBe(payloadDigest([2, 1]))
  })

  it('produces a lower-case 64-character hex digest', () => {
    expect(payloadDigest(VALID_RESULT)).toMatch(/^[0-9a-f]{64}$/)
  })
})

// ---------------------------------------------------------------------------
// Result validation — the evidence boundary
// ---------------------------------------------------------------------------

describe('result validation', () => {
  it('accepts a well-formed, fully sourced result', () => {
    const parsed = parseResearchResult(VALID_RESULT)
    expect(parsed.ok).toBe(true)
  })

  it('rejects a finding with no source URL', () => {
    const parsed = parseResearchResult({
      ...VALID_RESULT,
      findings: [{ ...VALID_FINDING, sourceUrl: undefined }],
    })
    expect(parsed.ok).toBe(false)
  })

  it('rejects a finding with no verbatim excerpt', () => {
    const parsed = parseResearchResult({
      ...VALID_RESULT,
      findings: [{ ...VALID_FINDING, sourceExcerpt: '' }],
    })
    expect(parsed.ok).toBe(false)
  })

  it('rejects a non-http source URL', () => {
    for (const sourceUrl of [
      'file:///etc/passwd',
      'data:text/html,<b>x</b>',
      'javascript:alert(1)',
      'not-a-url',
    ]) {
      const parsed = parseResearchResult({
        ...VALID_RESULT,
        findings: [{ ...VALID_FINDING, sourceUrl }],
      })
      expect(parsed.ok, sourceUrl).toBe(false)
    }
  })

  it('rejects a finding with no machine-comparable value', () => {
    const { valueNumber: _drop, ...noValue } = VALID_FINDING
    const parsed = parseResearchResult({ ...VALID_RESULT, findings: [noValue] })
    expect(parsed.ok).toBe(false)
  })

  it('rejects unknown keys rather than silently dropping them', () => {
    const parsed = parseResearchResult({
      ...VALID_RESULT,
      findings: [{ ...VALID_FINDING, confidence: 0.9 }],
    })
    expect(parsed.ok).toBe(false)
  })

  it('rejects a payload declaring a different schema version', () => {
    const parsed = parseResearchResult({
      ...VALID_RESULT,
      schemaVersion: 'research-result/0',
    })
    expect(parsed.ok).toBe(false)
  })

  it('reports issues with a field path a reviewer can act on', () => {
    const parsed = parseResearchResult({
      ...VALID_RESULT,
      findings: [{ ...VALID_FINDING, attribute: 'Not A Key' }],
    })
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) {
      expect(parsed.issues.join('\n')).toContain('findings.0.attribute')
    }
  })
})

// ---------------------------------------------------------------------------
// Enqueue
// ---------------------------------------------------------------------------

describe('enqueueJob', () => {
  it('writes the job, its version-1 input, and an audit row in one transaction', async () => {
    clientQuery
      .mockResolvedValueOnce({ rows: [{ id: 'job-1', kind: 'deep_research' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })

    const job = await enqueueJob({ kind: 'deep_research', brief: VALID_BRIEF })

    expect(job.id).toBe('job-1')
    expect(transactionMock).toHaveBeenCalledTimes(1)
    expect(clientQuery.mock.calls[1]?.[0]).toContain('INSERT INTO job_inputs')
    expect(clientQuery.mock.calls[1]?.[1]?.[2]).toBeNull()
    expect(clientQuery.mock.calls[2]?.[0]).toContain('INSERT INTO audit_log')
  })

  it('refuses a brief that fails validation, before any row exists', async () => {
    await expect(
      enqueueJob({ kind: 'deep_research', brief: { platformSlug: 'x' } }),
    ).rejects.toMatchObject({ code: 'invalid_payload' })
    expect(transactionMock).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Leasing
// ---------------------------------------------------------------------------

describe('leaseNextJob', () => {
  it('claims a job in a single atomic UPDATE that skips locked rows', async () => {
    sqlOneMock
      .mockResolvedValueOnce({ id: 'job-1', kind: 'deep_research', status: 'leased' })
      .mockResolvedValueOnce({ version: 1, payload: VALID_BRIEF, materials_prefix: null })

    const leased = await leaseNextJob({ workerId: 'worker-a' })

    expect(leased?.id).toBe('job-1')
    const [text] = sqlOneMock.mock.calls[0] ?? []
    expect(text).toContain('UPDATE jobs')
    expect(text).toContain('FOR UPDATE SKIP LOCKED')
    // A lapsed lease is reclaimable; a live one is not.
    expect(text).toContain("status = 'leased' AND lease_expires_at < now()")
    expect(text).toContain('attempts < max_attempts')
  })

  it('returns null when nothing is claimable', async () => {
    sqlOneMock.mockResolvedValueOnce(null)
    expect(await leaseNextJob({ workerId: 'worker-a' })).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Submission
// ---------------------------------------------------------------------------

describe('submitJobResult', () => {
  function stubJob(row: Record<string, unknown>) {
    clientQuery
      .mockResolvedValueOnce({ rows: [row] }) // SELECT ... FOR UPDATE
      .mockResolvedValueOnce({ rows: [{ next: 1 }] }) // version
      .mockResolvedValueOnce({ rows: [{ id: 'result-1' }] }) // INSERT result
      .mockResolvedValueOnce({ rows: [] }) // UPDATE jobs
      .mockResolvedValueOnce({ rows: [] }) // audit
  }

  it('stores the result with the digest of its canonical form', async () => {
    stubJob({ id: 'job-1', status: 'leased', leased_by: 'worker-a' })

    const outcome = await submitJobResult({
      jobId: 'job-1',
      payload: VALID_RESULT,
      submittedVia: 'hermes_job',
      submittedBy: 'worker-a',
    })

    expect(outcome.payloadSha256).toBe(payloadDigest(ResearchResult.parse(VALID_RESULT)))
    expect(outcome.version).toBe(1)
  })

  it('moves the job to submitted, never to succeeded', async () => {
    stubJob({ id: 'job-1', status: 'leased', leased_by: 'worker-a' })

    await submitJobResult({
      jobId: 'job-1',
      payload: VALID_RESULT,
      submittedVia: 'hermes_job',
      submittedBy: 'worker-a',
    })

    const update = clientQuery.mock.calls.find((call) =>
      String(call[0]).includes('UPDATE jobs'),
    )
    expect(String(update?.[0])).toContain("status = 'submitted'")
    expect(String(update?.[0])).not.toContain('succeeded')
  })

  it('never inserts a claim — acceptance is a separate, human step', async () => {
    stubJob({ id: 'job-1', status: 'leased', leased_by: 'worker-a' })

    await submitJobResult({
      jobId: 'job-1',
      payload: VALID_RESULT,
      submittedVia: 'hermes_job',
      submittedBy: 'worker-a',
    })

    for (const call of clientQuery.mock.calls) {
      expect(String(call[0])).not.toContain('INSERT INTO claims')
    }
  })

  it('refuses a worker submission against a lease it does not hold', async () => {
    clientQuery.mockResolvedValueOnce({
      rows: [{ id: 'job-1', status: 'leased', leased_by: 'worker-b' }],
    })

    await expect(
      submitJobResult({
        jobId: 'job-1',
        payload: VALID_RESULT,
        submittedVia: 'hermes_job',
        submittedBy: 'worker-a',
      }),
    ).rejects.toMatchObject({ code: 'lease_lost' })
  })

  it('allows the manual path to submit without holding a lease', async () => {
    stubJob({ id: 'job-1', status: 'pending', leased_by: null })

    const outcome = await submitJobResult({
      jobId: 'job-1',
      payload: VALID_RESULT,
      submittedVia: 'manual',
      submittedBy: 'operator@example.com',
    })

    expect(outcome.resultId).toBe('result-1')
  })

  it('rejects an invalid payload before opening a transaction', async () => {
    await expect(
      submitJobResult({
        jobId: 'job-1',
        payload: { ...VALID_RESULT, findings: [{ ...VALID_FINDING, sourceUrl: '' }] },
        submittedVia: 'manual',
        submittedBy: 'operator@example.com',
      }),
    ).rejects.toBeInstanceOf(JobError)
    expect(transactionMock).not.toHaveBeenCalled()
  })

  it('refuses to reopen a job that already succeeded', async () => {
    clientQuery.mockResolvedValueOnce({
      rows: [{ id: 'job-1', status: 'succeeded', leased_by: null }],
    })

    await expect(
      submitJobResult({
        jobId: 'job-1',
        payload: VALID_RESULT,
        submittedVia: 'manual',
        submittedBy: 'operator@example.com',
      }),
    ).rejects.toMatchObject({ code: 'invalid_state' })
  })
})

// ---------------------------------------------------------------------------
// Failure handling
// ---------------------------------------------------------------------------

describe('failJob', () => {
  it('dead-letters once attempts are exhausted and backs off otherwise', async () => {
    sqlOneMock.mockResolvedValueOnce({ status: 'dead_letter' })
    expect(await failJob('job-1', 'timeout', 'worker-a')).toBe('dead_letter')

    const [text] = sqlOneMock.mock.calls[0] ?? []
    expect(text).toContain('attempts >= max_attempts')
    expect(text).toContain('run_after = now() +')
  })

  it('truncates a very long error rather than failing the update', async () => {
    sqlOneMock.mockResolvedValueOnce({ status: 'pending' })
    await failJob('job-1', 'x'.repeat(10_000), 'worker-a')
    const params = sqlOneMock.mock.calls[0]?.[1] as unknown[]
    expect((params[1] as string).length).toBe(4000)
  })
})

// ---------------------------------------------------------------------------
// Manual fallback
// ---------------------------------------------------------------------------

describe('manual brief', () => {
  it('states the evidence rules and lists every question', () => {
    const markdown = renderBriefMarkdown({
      jobId: 'job-1',
      kind: 'deep_research',
      brief: { ...VALID_BRIEF, questions: ['Q one?', 'Q two?'] },
    })

    expect(markdown).toContain('exact sentence')
    expect(markdown).toContain('A model summary is not a source.')
    expect(markdown).toContain('1. Q one?')
    expect(markdown).toContain('2. Q two?')
    expect(markdown).toContain('`pricing.monthly_usd`')
  })

  it('degrades safely when the stored brief no longer matches the schema', () => {
    const markdown = renderBriefMarkdown({
      jobId: 'job-1',
      kind: 'deep_research',
      brief: { legacy: true },
    })
    expect(markdown).toContain('brief unavailable')
  })

  it('emits a template that itself passes result validation', () => {
    const template = JSON.parse(resultTemplate('example-agent')) as unknown
    expect(parseResearchResult(template).ok).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Adapter selection
// ---------------------------------------------------------------------------

describe('modelRuntime', () => {
  it('defaults to the manual adapter when the mode is unset or unrecognised', () => {
    delete process.env.MODEL_RUNTIME_MODE
    expect(modelRuntime().mode).toBe('manual')

    process.env.MODEL_RUNTIME_MODE = 'openai'
    expect(modelRuntime().mode).toBe('manual')
    delete process.env.MODEL_RUNTIME_MODE
  })

  it('selects the hermes job adapter only on an exact opt-in', () => {
    process.env.MODEL_RUNTIME_MODE = 'hermes_job'
    const runtime = modelRuntime()
    expect(runtime.mode).toBe('hermes_job')
    // The worker reads the job row; there is no rendered brief for it.
    expect(runtime.brief({ jobId: 'j', kind: 'deep_research', brief: VALID_BRIEF })).toBeNull()
    delete process.env.MODEL_RUNTIME_MODE
  })

  it('both modes queue work rather than calling anything synchronously', async () => {
    for (const mode of ['hermes_job', 'manual']) {
      clientQuery.mockReset()
      clientQuery
        .mockResolvedValueOnce({ rows: [{ id: 'job-1' }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })

      process.env.MODEL_RUNTIME_MODE = mode
      const job = await modelRuntime().request({
        kind: 'deep_research',
        brief: VALID_BRIEF,
      })
      // The only outcome of a request is a queued row.
      expect(job.id).toBe('job-1')
      expect(String(clientQuery.mock.calls[0]?.[0])).toContain('INSERT INTO jobs')
    }
    delete process.env.MODEL_RUNTIME_MODE
  })
})
