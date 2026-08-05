/**
 * The database-backed half of a VoiceGenie knowledge release:
 * src/lib/voice/knowledge.ts.
 *
 * The database is mocked, in the same style as tests/unit/profile-revisions.test.ts:
 * `transaction()` is stubbed to invoke its callback with a fake client whose
 * `query` is a single `vi.fn()`, so what is asserted is the SQL this module sends,
 * the order it sends it in, and — the load-bearing assertion for this file — that
 * `globalThis.fetch` is never touched by any exported function. Generating,
 * approving, and exporting a release must never make a provider network call;
 * this is proved directly rather than inferred from the absence of an import.
 *
 * migrations/0010_voice_knowledge.sql is asserted directly wherever the
 * guarantee is a database constraint (the freeze trigger, the one-approved
 * index, the content dedupe index) rather than application logic.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PublishableClaim } from '../../src/lib/evidence/publication'
import type { RubricDefinition } from '../../src/lib/recommendation/rubric'
import {
  buildVoiceKnowledgeRelease,
  voiceKnowledgeContentSha256,
  voiceKnowledgeRubricSha256,
  voiceKnowledgeSourceSetSha256,
} from '../../src/lib/voice/knowledge-release'

const { sqlMock, sqlOneMock, transactionMock, clientQuery, publishableClaimsMock, activeRubricMock } =
  vi.hoisted(() => {
    const clientQuery = vi.fn()
    return {
      sqlMock: vi.fn(),
      sqlOneMock: vi.fn(),
      clientQuery,
      publishableClaimsMock: vi.fn(),
      activeRubricMock: vi.fn(),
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

vi.mock('../../src/lib/evidence/publication', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/evidence/publication')>()
  return { ...actual, publishableClaims: publishableClaimsMock }
})

vi.mock('../../src/lib/recommendation/rubric', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/recommendation/rubric')>()
  return { ...actual, activeRubric: activeRubricMock }
})

import {
  VoiceKnowledgeError,
  approveVoiceKnowledgeRelease,
  currentApprovedRelease,
  exportApprovedRelease,
  generateVoiceKnowledgeRelease,
  listVoiceKnowledgeReleases,
  readVoiceKnowledgeRelease,
} from '../../src/lib/voice/knowledge'

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')
const MIGRATION = readFileSync(path.join(REPO_ROOT, 'migrations/0010_voice_knowledge.sql'), 'utf8')

const PLATFORM_ID = '11111111-1111-4111-8111-111111111111'
const PLATFORM = { id: PLATFORM_ID, slug: 'example-agent', name: 'Example Agent' }
const CLAIM_ID = '22222222-2222-4222-8222-222222222222'
const RELEASE_ID = '33333333-3333-4333-8333-333333333333'
const ACTOR_ID = '55555555-5555-4555-8555-555555555555'
const OUTGOING_ID = '66666666-6666-4666-8666-666666666666'

const RUBRIC: RubricDefinition = {
  criteria: [
    {
      key: 'local_data_storage',
      label: 'Keeps data stored locally rather than in a vendor cloud',
      attribute: 'local_data_storage',
      mode: 'boolean_match',
      target: true,
      weight: 3,
    },
  ],
}

function claim(overrides: Partial<PublishableClaim> = {}): PublishableClaim {
  return {
    id: CLAIM_ID,
    platformId: PLATFORM_ID,
    attribute: 'pricing.monthly',
    valueText: null,
    valueNumber: '20',
    valueBoolean: null,
    unit: 'USD/month',
    statement: 'Costs $20/month.',
    sourceExcerpt: 'Pricing page excerpt.',
    verifiedAt: new Date('2026-01-01T00:00:00.000Z'),
    expiresAt: new Date('2027-01-01T00:00:00.000Z'),
    sourceUrl: 'https://vendor.example.com/pricing',
    sourceTitle: 'Pricing',
    sourcePublisher: 'Vendor',
    sourceCapturedAt: new Date('2026-01-01T00:00:00.000Z'),
    sourceStorageKey: 'sources/private/abc123',
    sourceContentSha256: 'a'.repeat(64),
    ...overrides,
  }
}

/** The SQL text of every statement sent through the transaction client, in order. */
function queries(): string[] {
  return clientQuery.mock.calls.map((call) => String(call[0]))
}

beforeEach(() => {
  // mockReset (not clearAllMocks) — clearAllMocks leaves queued
  // mockResolvedValueOnce values in place, which would leak an unconsumed
  // response from one test into the next.
  sqlMock.mockReset()
  sqlOneMock.mockReset()
  clientQuery.mockReset()
  publishableClaimsMock.mockReset()
  activeRubricMock.mockReset()
  transactionMock.mockReset()
  vi.unstubAllGlobals()
  transactionMock.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) =>
    fn({ query: clientQuery }),
  )
  publishableClaimsMock.mockResolvedValue([claim()])
  activeRubricMock.mockResolvedValue({ version: 'v1', definition: RUBRIC, source: 'db' })
  sqlMock.mockResolvedValue([])
  sqlOneMock.mockResolvedValue(null)
})

// ---------------------------------------------------------------------------

describe('the schema, not the application, enforces the release invariants', () => {
  it('allows at most one approved release at a time', () => {
    expect(MIGRATION).toMatch(
      /CREATE UNIQUE INDEX[\s\S]*?voice_knowledge_releases[\s\S]*?WHERE state = 'approved'/,
    )
  })

  it('deduplicates live content by digest', () => {
    expect(MIGRATION).toMatch(
      /CREATE UNIQUE INDEX[\s\S]*?content_sha256[\s\S]*?WHERE state <> 'superseded'/,
    )
  })

  it('constrains release state to the documented lifecycle', () => {
    expect(MIGRATION).toMatch(/state[\s\S]*?CHECK \(state IN \('draft', 'approved', 'superseded'\)\)/)
  })

  it('freezes content with a trigger, because a grant cannot express partial column immutability', () => {
    expect(MIGRATION).toMatch(/CREATE TRIGGER voice_knowledge_releases_freeze_content/)
    expect(MIGRATION).toMatch(/BEFORE UPDATE ON voice_knowledge_releases/)
  })

  it('never grants the application permission to delete a release', () => {
    const grants = MIGRATION.match(/GRANT[^;]*voice_knowledge_releases[^;]*;/g) ?? []
    expect(grants.length).toBeGreaterThan(0)
    expect(grants.some((g) => /DELETE/.test(g))).toBe(false)
  })

  it('grants the worker nothing', () => {
    expect(MIGRATION).not.toMatch(/hermes_worker/)
  })
})

// ---------------------------------------------------------------------------

describe('generateVoiceKnowledgeRelease', () => {
  it('refuses when there are no publishable claims, without touching the database', async () => {
    publishableClaimsMock.mockResolvedValue([])

    await expect(generateVoiceKnowledgeRelease({ actorId: ACTOR_ID })).rejects.toMatchObject({
      code: 'no_evidence',
    })
    expect(clientQuery).not.toHaveBeenCalled()
  })

  it('refuses when the active rubric did not come from a real rubric_versions row', async () => {
    activeRubricMock.mockResolvedValue({ version: 'default-v0', definition: RUBRIC, source: 'default' })

    await expect(generateVoiceKnowledgeRelease({ actorId: ACTOR_ID })).rejects.toMatchObject({
      code: 'no_rubric',
    })
    expect(clientQuery).not.toHaveBeenCalled()
  })

  it('inserts a draft, never any other state, and writes an audit record', async () => {
    clientQuery
      .mockResolvedValueOnce({ rows: [PLATFORM] }) // platform identities
      .mockResolvedValueOnce({ rows: [{ id: RELEASE_ID, version: 1 }] }) // insert
      .mockResolvedValueOnce({ rows: [] }) // audit

    const outcome = await generateVoiceKnowledgeRelease({ actorId: ACTOR_ID })

    expect(outcome).toMatchObject({ releaseId: RELEASE_ID, version: 1, reused: false })
    const insert = queries().find((q) => /INSERT INTO voice_knowledge_releases/.test(q))
    expect(insert).toContain("'draft'")
    expect(insert).not.toMatch(/'approved'/)
    const audit = queries().find((q) => /INSERT INTO audit_log/.test(q))
    expect(audit).toBeDefined()
    expect(audit).toContain('voice_knowledge_release.generated')
  })

  it('returns the existing row instead of a duplicate when identical content already exists', async () => {
    const release = buildVoiceKnowledgeRelease({
      claims: [claim()],
      platforms: [PLATFORM],
      rubric: { version: 'v1', definition: RUBRIC },
      now: new Date('2026-05-01T00:00:00.000Z'),
    })
    clientQuery
      .mockResolvedValueOnce({ rows: [PLATFORM] }) // platform identities
      .mockResolvedValueOnce({ rows: [] }) // insert conflicts -> nothing returned
      .mockResolvedValueOnce({ rows: [{ id: RELEASE_ID, version: 4, content: release }] }) // existing

    const outcome = await generateVoiceKnowledgeRelease({ actorId: ACTOR_ID })

    expect(outcome.reused).toBe(true)
    expect(outcome.releaseId).toBe(RELEASE_ID)
    expect(outcome.version).toBe(4)
    // Reuse writes no new audit entry — nothing new happened.
    expect(queries().some((q) => /INSERT INTO audit_log/.test(q))).toBe(false)
  })

  it('makes no network request', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    clientQuery
      .mockResolvedValueOnce({ rows: [PLATFORM] })
      .mockResolvedValueOnce({ rows: [{ id: RELEASE_ID, version: 1 }] })
      .mockResolvedValueOnce({ rows: [] })

    await generateVoiceKnowledgeRelease({ actorId: ACTOR_ID })

    expect(fetchMock).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------

describe('approveVoiceKnowledgeRelease', () => {
  function draftRowFor(claims: PublishableClaim[]) {
    const release = buildVoiceKnowledgeRelease({
      claims,
      platforms: [PLATFORM],
      rubric: { version: 'v1', definition: RUBRIC },
      now: new Date('2026-05-01T00:00:00.000Z'),
    })
    return {
      id: RELEASE_ID,
      version: 2,
      state: 'draft',
      content: release,
      content_sha256: voiceKnowledgeContentSha256(release),
      source_set_sha256: voiceKnowledgeSourceSetSha256(claims),
      rubric_sha256: voiceKnowledgeRubricSha256(RUBRIC),
      rubric_version: 'v1',
      claim_ids: release.facts.map((f) => f.claimId),
    }
  }

  it('approves when nothing has drifted, superseding the previously approved release', async () => {
    const claims = [claim()]
    const row = draftRowFor(claims)
    clientQuery
      .mockResolvedValueOnce({ rows: [row] }) // draft FOR UPDATE
      .mockResolvedValueOnce({ rows: [PLATFORM] }) // platform identities (rebuild)
      .mockResolvedValueOnce({ rows: [{ id: OUTGOING_ID }] }) // currently approved FOR UPDATE
      .mockResolvedValueOnce({ rows: [] }) // supersede outgoing
      .mockResolvedValueOnce({ rows: [] }) // audit: superseded
      .mockResolvedValueOnce({ rows: [{ id: RELEASE_ID, version: 2 }] }) // approve
      .mockResolvedValueOnce({ rows: [] }) // audit: approved

    const outcome = await approveVoiceKnowledgeRelease({
      releaseId: RELEASE_ID,
      approverId: ACTOR_ID,
      expectedContentSha256: row.content_sha256,
    })

    expect(outcome).toEqual({ releaseId: RELEASE_ID, version: 2, supersededReleaseId: OUTGOING_ID })
    const approve = queries().find((q) => /UPDATE voice_knowledge_releases[\s\S]*'approved'/.test(q))
    expect(approve).toBeDefined()
    expect(queries().filter((q) => /INSERT INTO audit_log/.test(q))).toHaveLength(2)
  })

  it('approves with no supersede when nothing is currently approved', async () => {
    const claims = [claim()]
    const row = draftRowFor(claims)
    clientQuery
      .mockResolvedValueOnce({ rows: [row] })
      .mockResolvedValueOnce({ rows: [PLATFORM] })
      .mockResolvedValueOnce({ rows: [] }) // no currently approved release
      .mockResolvedValueOnce({ rows: [{ id: RELEASE_ID, version: 2 }] }) // approve
      .mockResolvedValueOnce({ rows: [] }) // audit: approved

    const outcome = await approveVoiceKnowledgeRelease({
      releaseId: RELEASE_ID,
      approverId: ACTOR_ID,
      expectedContentSha256: row.content_sha256,
    })

    expect(outcome.supersededReleaseId).toBeNull()
    expect(queries().filter((q) => /INSERT INTO audit_log/.test(q))).toHaveLength(1)
  })

  it('refuses when the release does not exist', async () => {
    clientQuery.mockResolvedValueOnce({ rows: [] })

    await expect(
      approveVoiceKnowledgeRelease({
        releaseId: RELEASE_ID,
        approverId: ACTOR_ID,
        expectedContentSha256: 'a'.repeat(64),
      }),
    ).rejects.toMatchObject({ code: 'not_found' })
  })

  it('refuses a release that is not a draft', async () => {
    const row = { ...draftRowFor([claim()]), state: 'approved' }
    clientQuery.mockResolvedValueOnce({ rows: [row] })

    await expect(
      approveVoiceKnowledgeRelease({
        releaseId: RELEASE_ID,
        approverId: ACTOR_ID,
        expectedContentSha256: row.content_sha256,
      }),
    ).rejects.toMatchObject({ code: 'invalid_state' })
  })

  it('refuses when the operator approved a different digest than what is stored', async () => {
    const row = draftRowFor([claim()])
    clientQuery.mockResolvedValueOnce({ rows: [row] })

    await expect(
      approveVoiceKnowledgeRelease({
        releaseId: RELEASE_ID,
        approverId: ACTOR_ID,
        expectedContentSha256: 'f'.repeat(64),
      }),
    ).rejects.toMatchObject({ code: 'digest_mismatch' })
  })

  it('refuses on drift when a claim has been withdrawn since the draft was built', async () => {
    const row = draftRowFor([claim()])
    clientQuery
      .mockResolvedValueOnce({ rows: [row] })
      .mockResolvedValueOnce({ rows: [PLATFORM] })
    publishableClaimsMock.mockResolvedValue([]) // the claim is no longer publishable

    await expect(
      approveVoiceKnowledgeRelease({
        releaseId: RELEASE_ID,
        approverId: ACTOR_ID,
        expectedContentSha256: row.content_sha256,
      }),
    ).rejects.toMatchObject({ code: 'drifted' })
  })

  it('refuses on drift when the rubric changed since the draft was built', async () => {
    const row = draftRowFor([claim()])
    clientQuery
      .mockResolvedValueOnce({ rows: [row] })
      .mockResolvedValueOnce({ rows: [PLATFORM] })
    activeRubricMock.mockResolvedValue({
      version: 'v2',
      definition: { criteria: [{ ...RUBRIC.criteria[0]!, weight: 99 }] },
      source: 'db',
    })

    await expect(
      approveVoiceKnowledgeRelease({
        releaseId: RELEASE_ID,
        approverId: ACTOR_ID,
        expectedContentSha256: row.content_sha256,
      }),
    ).rejects.toMatchObject({ code: 'drifted' })
  })

  it('refuses as stale when a fact in the stored release has since expired, even with no drift', async () => {
    const soonExpiring = claim({ expiresAt: new Date('2026-05-02T00:00:00.000Z') })
    const row = draftRowFor([soonExpiring])
    clientQuery
      .mockResolvedValueOnce({ rows: [row] })
      .mockResolvedValueOnce({ rows: [PLATFORM] })
    publishableClaimsMock.mockResolvedValue([soonExpiring])

    const realNow = Date.now
    Date.now = () => new Date('2027-01-01T00:00:00.000Z').getTime()
    try {
      await expect(
        approveVoiceKnowledgeRelease({
          releaseId: RELEASE_ID,
          approverId: ACTOR_ID,
          expectedContentSha256: row.content_sha256,
        }),
      ).rejects.toMatchObject({ code: 'stale' })
    } finally {
      Date.now = realNow
    }
  })

  it('makes no network request', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const row = draftRowFor([claim()])
    clientQuery
      .mockResolvedValueOnce({ rows: [row] })
      .mockResolvedValueOnce({ rows: [PLATFORM] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: RELEASE_ID, version: 2 }] })
      .mockResolvedValueOnce({ rows: [] })

    await approveVoiceKnowledgeRelease({
      releaseId: RELEASE_ID,
      approverId: ACTOR_ID,
      expectedContentSha256: row.content_sha256,
    })

    expect(fetchMock).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------

describe('reads fail closed on an unparseable stored release', () => {
  it('currentApprovedRelease returns null rather than throwing or rendering it partially', async () => {
    sqlOneMock.mockResolvedValue({
      id: RELEASE_ID,
      version: 1,
      state: 'approved',
      content: { not: 'a release' },
      content_sha256: 'a'.repeat(64),
      source_set_sha256: 'a'.repeat(64),
      rubric_sha256: 'a'.repeat(64),
      rubric_version: 'v1',
      claim_ids: [],
      created_at: new Date(),
      created_by: null,
      approved_at: new Date(),
      approved_by: ACTOR_ID,
      approval_note: null,
      superseded_at: null,
      supersedes_release_id: null,
    })

    await expect(currentApprovedRelease()).resolves.toBeNull()
  })

  it('readVoiceKnowledgeRelease returns null the same way', async () => {
    sqlOneMock.mockResolvedValue({
      id: RELEASE_ID,
      version: 1,
      state: 'draft',
      content: 'not even an object',
      content_sha256: 'a'.repeat(64),
      source_set_sha256: 'a'.repeat(64),
      rubric_sha256: 'a'.repeat(64),
      rubric_version: 'v1',
      claim_ids: [],
      created_at: new Date(),
      created_by: null,
      approved_at: null,
      approved_by: null,
      approval_note: null,
      superseded_at: null,
      supersedes_release_id: null,
    })

    await expect(readVoiceKnowledgeRelease(RELEASE_ID)).resolves.toBeNull()
  })

  it('currentApprovedRelease returns null when nothing is approved', async () => {
    sqlOneMock.mockResolvedValue(null)
    await expect(currentApprovedRelease()).resolves.toBeNull()
  })
})

describe('listVoiceKnowledgeReleases', () => {
  it('orders by version descending and does not touch content', async () => {
    sqlMock.mockResolvedValue([
      { id: RELEASE_ID, version: 3, state: 'approved', content_sha256: 'a'.repeat(64), created_at: new Date(), approved_at: new Date() },
    ])

    const list = await listVoiceKnowledgeReleases(10)
    expect(list).toHaveLength(1)
    expect(String(sqlMock.mock.calls[0]?.[0])).toMatch(/ORDER BY version DESC/)
  })
})

// ---------------------------------------------------------------------------

describe('exportApprovedRelease', () => {
  it('refuses when there is no approved release', async () => {
    sqlOneMock.mockResolvedValue(null)

    await expect(exportApprovedRelease({ actorId: ACTOR_ID })).rejects.toMatchObject({
      code: 'not_approved',
    })
    expect(sqlMock).not.toHaveBeenCalled()
  })

  it('refuses to export an approved release whose stored content no longer parses', async () => {
    sqlOneMock.mockResolvedValue({
      id: RELEASE_ID,
      version: 1,
      content: { not: 'a release' },
      content_sha256: 'a'.repeat(64),
    })

    await expect(exportApprovedRelease({ actorId: ACTOR_ID })).rejects.toMatchObject({
      code: 'unparseable',
    })
  })

  it('returns the approved release and writes an .exported audit entry', async () => {
    const release = buildVoiceKnowledgeRelease({
      claims: [claim()],
      platforms: [PLATFORM],
      rubric: { version: 'v1', definition: RUBRIC },
    })
    sqlOneMock.mockResolvedValue({
      id: RELEASE_ID,
      version: 5,
      content: release,
      content_sha256: voiceKnowledgeContentSha256(release),
    })

    const outcome = await exportApprovedRelease({ actorId: ACTOR_ID })

    expect(outcome.releaseId).toBe(RELEASE_ID)
    expect(outcome.version).toBe(5)
    expect(outcome.release).toEqual(release)
    expect(sqlMock).toHaveBeenCalledTimes(1)
    expect(String(sqlMock.mock.calls[0]?.[0])).toMatch(/INSERT INTO audit_log/)
    expect(String(sqlMock.mock.calls[0]?.[0])).toMatch(/voice_knowledge_release\.exported/)
  })

  it('makes no network request', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const release = buildVoiceKnowledgeRelease({
      claims: [claim()],
      platforms: [PLATFORM],
      rubric: { version: 'v1', definition: RUBRIC },
    })
    sqlOneMock.mockResolvedValue({
      id: RELEASE_ID,
      version: 5,
      content: release,
      content_sha256: voiceKnowledgeContentSha256(release),
    })

    await exportApprovedRelease({ actorId: ACTOR_ID })

    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('VoiceKnowledgeError', () => {
  it('carries a code, mirroring ProfileError', () => {
    const error = new VoiceKnowledgeError('nope', 'not_found')
    expect(error.code).toBe('not_found')
    expect(error.name).toBe('VoiceKnowledgeError')
  })
})
