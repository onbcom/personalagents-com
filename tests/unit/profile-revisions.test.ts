/**
 * Profile revision tests.
 *
 * SPEC.md rev 2.3 §10.5 and §11.6 describe publication as four separate things:
 * lock the approved claim set, create an immutable revision, atomically switch
 * an active-version pointer, and be able to reverse it. These tests hold each
 * of them, plus the property that makes them worth having — the public read
 * path cannot reach a claim, a pending revision, or a withdrawn platform.
 *
 * The database is mocked. What is asserted is the SQL these functions send and
 * the order they send it in, because that is where the invariants live; the
 * migration text is asserted directly where the guarantee is a constraint
 * rather than a statement.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { sqlMock, sqlOneMock, transactionMock, clientQuery, publishableClaimsMock } = vi.hoisted(
  () => {
    const clientQuery = vi.fn()
    return {
      sqlMock: vi.fn(),
      sqlOneMock: vi.fn(),
      clientQuery,
      publishableClaimsMock: vi.fn(),
      transactionMock: vi.fn(async (fn: (c: unknown) => Promise<unknown>) =>
        fn({ query: clientQuery }),
      ),
    }
  },
)

vi.mock('../../src/lib/db', () => ({
  sql: sqlMock,
  sqlOne: sqlOneMock,
  transaction: transactionMock,
}))

vi.mock('../../src/lib/evidence/publication', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/evidence/publication')>()
  return { ...actual, publishableClaims: publishableClaimsMock }
})

import { buildProfileDocument, claimSetSha256 } from '../../src/lib/profile/document'
import type { PublishableClaim } from '../../src/lib/evidence/publication'
import {
  ProfileError,
  activeProfileDocument,
  activeProfileDocuments,
  createProfileRevision,
  publishProfileRevision,
  rollbackProfile,
} from '../../src/lib/profile/revisions'

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')
const MIGRATION = readFileSync(path.join(REPO_ROOT, 'migrations/0006_profiles.sql'), 'utf8')

const PLATFORM_ID = '11111111-1111-4111-8111-111111111111'
const REVISION_ID = '33333333-3333-4333-8333-333333333333'
const PREVIOUS_ID = '44444444-4444-4444-8444-444444444444'
const ACTOR_ID = '55555555-5555-4555-8555-555555555555'
const CLAIM_ID = '22222222-2222-4222-8222-222222222222'

const PLATFORM_ROW = {
  id: PLATFORM_ID,
  slug: 'example-agent',
  name: 'Example Agent',
  vendor: 'Example Inc.',
  homepage_url: 'https://example.com/',
  status: 'published',
  withdrawn_at: null,
}

function claim(overrides: Partial<PublishableClaim> = {}): PublishableClaim {
  return {
    id: CLAIM_ID,
    platformId: PLATFORM_ID,
    attribute: 'monthly_price_usd',
    valueText: null,
    valueNumber: '20',
    valueBoolean: null,
    unit: 'USD/month',
    statement: 'The Pro plan costs 20 US dollars per month.',
    sourceExcerpt: 'Pro — $20/month.',
    verifiedAt: new Date('2026-08-01T00:00:00.000Z'),
    expiresAt: new Date('2026-11-01T00:00:00.000Z'),
    sourceUrl: 'https://example.com/pricing',
    sourceTitle: 'Pricing',
    sourcePublisher: 'Example Inc.',
    sourceCapturedAt: new Date('2026-08-01T00:00:00.000Z'),
    sourceStorageKey: 'sources/example/pricing.html',
    sourceContentSha256: 'a'.repeat(64),
    ...overrides,
  }
}

function documentFor(claims: PublishableClaim[]) {
  return buildProfileDocument({
    platform: {
      id: PLATFORM_ID,
      slug: 'example-agent',
      name: 'Example Agent',
      vendor: 'Example Inc.',
      homepageUrl: 'https://example.com/',
    },
    claims,
    withheld: { conflicted: 0, expired: 0 },
    now: new Date('2026-08-05T00:00:00.000Z'),
  })
}

/** The SQL text of every statement sent inside the transaction, in order. */
function queries(): string[] {
  return clientQuery.mock.calls.map((call) => String(call[0]))
}

beforeEach(() => {
  sqlMock.mockReset()
  sqlOneMock.mockReset()
  clientQuery.mockReset()
  publishableClaimsMock.mockReset()
  transactionMock.mockReset()
  transactionMock.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) =>
    fn({ query: clientQuery }),
  )
  sqlMock.mockResolvedValue([])
  publishableClaimsMock.mockResolvedValue([claim()])
})

// ---------------------------------------------------------------------------

describe('the schema, not the application, enforces the publication invariants', () => {
  it('allows at most one published revision per platform', () => {
    expect(MIGRATION).toMatch(/CREATE UNIQUE INDEX[\s\S]*?profile_revisions[\s\S]*?WHERE state = 'published'/)
  })

  it('constrains revision state to the documented lifecycle', () => {
    expect(MIGRATION).toMatch(
      /state[\s\S]*?CHECK \(state IN \('draft', 'published', 'superseded', 'rolled_back'\)\)/,
    )
  })

  it('keeps the active pointer to one row per platform', () => {
    expect(MIGRATION).toMatch(/platform_id\s+UUID PRIMARY KEY/)
  })

  it('requires a published revision to record who approved it and when', () => {
    expect(MIGRATION).toMatch(/state <> 'published' OR \(approved_by IS NOT NULL AND published_at IS NOT NULL\)/)
  })

  it('never grants the application permission to delete a revision', () => {
    // An immutable record that can be deleted is not immutable. Rollback marks
    // state; it does not remove history.
    const grants = MIGRATION.match(/GRANT[^;]*profile_revisions[^;]*;/g) ?? []
    expect(grants.length).toBeGreaterThan(0)
    expect(grants.some((g) => /DELETE/.test(g))).toBe(false)
  })
})

// ---------------------------------------------------------------------------

describe('createProfileRevision', () => {
  it('builds the revision from the publication gate and nothing else', async () => {
    clientQuery
      .mockResolvedValueOnce({ rows: [PLATFORM_ROW] }) // platform
      .mockResolvedValueOnce({ rows: [{ conflicted: '0', expired: '0' }] }) // withheld
      .mockResolvedValueOnce({ rows: [{ id: REVISION_ID }] }) // insert
      .mockResolvedValueOnce({ rows: [] }) // audit

    const outcome = await createProfileRevision({ platformId: PLATFORM_ID, actorId: ACTOR_ID })

    expect(publishableClaimsMock).toHaveBeenCalledWith(PLATFORM_ID)
    expect(outcome.revisionId).toBe(REVISION_ID)
    expect(outcome.claimSetSha256).toBe(claimSetSha256([CLAIM_ID]))
    expect(outcome.document.claimIds).toEqual([CLAIM_ID])
  })

  it('refuses when the platform has no publishable claims', async () => {
    publishableClaimsMock.mockResolvedValue([])
    clientQuery.mockResolvedValueOnce({ rows: [PLATFORM_ROW] })

    await expect(
      createProfileRevision({ platformId: PLATFORM_ID, actorId: ACTOR_ID }),
    ).rejects.toMatchObject({ code: 'no_evidence' })
  })

  it('refuses when the platform has not been approved for publication', async () => {
    clientQuery.mockResolvedValueOnce({ rows: [{ ...PLATFORM_ROW, status: 'in_review' }] })

    await expect(
      createProfileRevision({ platformId: PLATFORM_ID, actorId: ACTOR_ID }),
    ).rejects.toMatchObject({ code: 'not_publishable' })
  })

  it('refuses when the platform does not exist', async () => {
    clientQuery.mockResolvedValueOnce({ rows: [] })

    await expect(
      createProfileRevision({ platformId: PLATFORM_ID, actorId: ACTOR_ID }),
    ).rejects.toBeInstanceOf(ProfileError)
  })

  it('records the withheld counts the gate reported', async () => {
    clientQuery
      .mockResolvedValueOnce({ rows: [PLATFORM_ROW] })
      .mockResolvedValueOnce({ rows: [{ conflicted: '2', expired: '1' }] })
      .mockResolvedValueOnce({ rows: [{ id: REVISION_ID }] })
      .mockResolvedValueOnce({ rows: [] })

    const outcome = await createProfileRevision({ platformId: PLATFORM_ID, actorId: ACTOR_ID })
    expect(outcome.document.withheld).toEqual({ conflicted: 2, expired: 1 })
  })

  it('inserts the revision as a draft, never as published', async () => {
    clientQuery
      .mockResolvedValueOnce({ rows: [PLATFORM_ROW] })
      .mockResolvedValueOnce({ rows: [{ conflicted: '0', expired: '0' }] })
      .mockResolvedValueOnce({ rows: [{ id: REVISION_ID }] })
      .mockResolvedValueOnce({ rows: [] })

    await createProfileRevision({ platformId: PLATFORM_ID, actorId: ACTOR_ID })

    const insert = queries().find((q) => /INSERT INTO profile_revisions/.test(q))
    expect(insert).toBeDefined()
    expect(insert).toContain("'draft'")
    expect(insert).not.toMatch(/published_at\s*=|'published'/)
  })

  it('writes an audit record for the creation', async () => {
    clientQuery
      .mockResolvedValueOnce({ rows: [PLATFORM_ROW] })
      .mockResolvedValueOnce({ rows: [{ conflicted: '0', expired: '0' }] })
      .mockResolvedValueOnce({ rows: [{ id: REVISION_ID }] })
      .mockResolvedValueOnce({ rows: [] })

    await createProfileRevision({ platformId: PLATFORM_ID, actorId: ACTOR_ID })
    expect(queries().some((q) => /INSERT INTO audit_log/.test(q))).toBe(true)
  })
})

// ---------------------------------------------------------------------------

describe('publishProfileRevision', () => {
  const draftRow = {
    id: REVISION_ID,
    platform_id: PLATFORM_ID,
    state: 'draft',
    claim_set_sha256: claimSetSha256([CLAIM_ID]),
    document: documentFor([claim()]),
  }

  function arrangePublish(overrides: Partial<typeof draftRow> = {}) {
    clientQuery
      .mockResolvedValueOnce({ rows: [{ ...draftRow, ...overrides }] }) // revision FOR UPDATE
      .mockResolvedValueOnce({ rows: [PLATFORM_ROW] }) // platform FOR UPDATE
      .mockResolvedValueOnce({ rows: [] }) // current pointer (none)
      .mockResolvedValueOnce({ rows: [{ id: REVISION_ID }] }) // publish revision
      .mockResolvedValueOnce({ rows: [] }) // pointer upsert
      .mockResolvedValueOnce({ rows: [] }) // audit
  }

  it('activates the revision and switches the pointer in one transaction', async () => {
    arrangePublish()

    await publishProfileRevision({ revisionId: REVISION_ID, approverId: ACTOR_ID })

    expect(transactionMock).toHaveBeenCalledTimes(1)
    const sent = queries()
    expect(sent.some((q) => /UPDATE profile_revisions[\s\S]*'published'/.test(q))).toBe(true)
    expect(sent.some((q) => /INSERT INTO profile_active_revisions[\s\S]*ON CONFLICT/.test(q))).toBe(
      true,
    )
  })

  it('refuses a revision whose evidence moved after it was built', async () => {
    // The whole point of storing the claim-set hash: between building a
    // revision and approving it, a claim can be withdrawn, expire, or fall into
    // conflict. Publishing the stale document would put a fact on the site that
    // the gate would now refuse.
    arrangePublish()
    publishableClaimsMock.mockResolvedValue([claim({ id: '99999999-9999-4999-8999-999999999999' })])

    await expect(
      publishProfileRevision({ revisionId: REVISION_ID, approverId: ACTOR_ID }),
    ).rejects.toMatchObject({ code: 'claim_set_changed' })
  })

  it('refuses to publish a revision that is not a draft', async () => {
    arrangePublish({ state: 'superseded' })

    await expect(
      publishProfileRevision({ revisionId: REVISION_ID, approverId: ACTOR_ID }),
    ).rejects.toMatchObject({ code: 'invalid_state' })
  })

  it('refuses when the platform is no longer approved for publication', async () => {
    clientQuery
      .mockResolvedValueOnce({ rows: [draftRow] })
      .mockResolvedValueOnce({ rows: [{ ...PLATFORM_ROW, status: 'withdrawn' }] })

    await expect(
      publishProfileRevision({ revisionId: REVISION_ID, approverId: ACTOR_ID }),
    ).rejects.toMatchObject({ code: 'not_publishable' })
  })

  it('supersedes the outgoing revision and remembers it for rollback', async () => {
    clientQuery
      .mockResolvedValueOnce({ rows: [draftRow] })
      .mockResolvedValueOnce({ rows: [PLATFORM_ROW] })
      .mockResolvedValueOnce({ rows: [{ revision_id: PREVIOUS_ID }] }) // pointer exists
      .mockResolvedValueOnce({ rows: [] }) // supersede outgoing
      .mockResolvedValueOnce({ rows: [{ id: REVISION_ID }] }) // publish incoming
      .mockResolvedValueOnce({ rows: [] }) // pointer upsert
      .mockResolvedValueOnce({ rows: [] }) // audit

    await publishProfileRevision({ revisionId: REVISION_ID, approverId: ACTOR_ID })

    const supersede = clientQuery.mock.calls.find(
      (call) => /UPDATE profile_revisions[\s\S]*'superseded'/.test(String(call[0])),
    )
    expect(supersede?.[1]).toContain(PREVIOUS_ID)

    const pointer = clientQuery.mock.calls.find((call) =>
      /INSERT INTO profile_active_revisions/.test(String(call[0])),
    )
    expect(pointer?.[1]).toContain(PREVIOUS_ID)
  })

  it('attributes the approval to the approver', async () => {
    arrangePublish()
    await publishProfileRevision({ revisionId: REVISION_ID, approverId: ACTOR_ID })

    const publish = clientQuery.mock.calls.find((call) =>
      /UPDATE profile_revisions[\s\S]*'published'/.test(String(call[0])),
    )
    expect(publish?.[1]).toContain(ACTOR_ID)
    expect(queries().some((q) => /INSERT INTO audit_log/.test(q))).toBe(true)
  })
})

// ---------------------------------------------------------------------------

describe('rollbackProfile', () => {
  it('restores the predecessor and marks the bad revision rolled back', async () => {
    clientQuery
      .mockResolvedValueOnce({
        rows: [{ revision_id: REVISION_ID, previous_revision_id: PREVIOUS_ID }],
      })
      .mockResolvedValueOnce({
        rows: [{ id: PREVIOUS_ID, state: 'superseded', supersedes_revision_id: null }],
      })
      .mockResolvedValueOnce({ rows: [{ id: REVISION_ID }] }) // mark rolled_back
      .mockResolvedValueOnce({ rows: [{ id: PREVIOUS_ID }] }) // restore predecessor
      .mockResolvedValueOnce({ rows: [] }) // pointer update
      .mockResolvedValueOnce({ rows: [] }) // audit

    await rollbackProfile({ platformId: PLATFORM_ID, actorId: ACTOR_ID, reason: 'bad pricing' })

    const sent = queries()
    expect(sent.some((q) => /'rolled_back'/.test(q))).toBe(true)
    expect(sent.some((q) => /UPDATE profile_active_revisions/.test(q))).toBe(true)
    expect(sent.some((q) => /INSERT INTO audit_log/.test(q))).toBe(true)
  })

  it('refuses when there is no predecessor to return to', async () => {
    clientQuery.mockResolvedValueOnce({
      rows: [{ revision_id: REVISION_ID, previous_revision_id: null }],
    })

    await expect(
      rollbackProfile({ platformId: PLATFORM_ID, actorId: ACTOR_ID, reason: 'bad' }),
    ).rejects.toMatchObject({ code: 'no_predecessor' })
  })

  it('refuses when the platform has no active profile at all', async () => {
    clientQuery.mockResolvedValueOnce({ rows: [] })

    await expect(
      rollbackProfile({ platformId: PLATFORM_ID, actorId: ACTOR_ID, reason: 'bad' }),
    ).rejects.toMatchObject({ code: 'not_found' })
  })
})

// ---------------------------------------------------------------------------

describe('activeProfileDocument — the only public read path', () => {
  it('reads the pointer and the revision, never the claims tables', async () => {
    sqlOneMock.mockResolvedValue({
      revision_id: REVISION_ID,
      document: documentFor([claim()]),
      published_at: new Date('2026-08-05T00:00:00.000Z'),
    })

    const active = await activeProfileDocument('example-agent')

    expect(active?.revisionId).toBe(REVISION_ID)
    const text = String(sqlOneMock.mock.calls[0]?.[0])
    expect(text).toMatch(/FROM profile_active_revisions/)
    expect(text).not.toMatch(/\bclaims\b|\bsources\b|claim_conflicts/)
  })

  it('requires the platform to still be published and not withdrawn', async () => {
    sqlOneMock.mockResolvedValue(null)
    await activeProfileDocument('example-agent')

    const text = String(sqlOneMock.mock.calls[0]?.[0])
    expect(text).toContain("p.status = 'published'")
    expect(text).toContain('p.withdrawn_at IS NULL')
    expect(text).toContain("r.state = 'published'")
  })

  it('returns null when nothing is published for that slug', async () => {
    sqlOneMock.mockResolvedValue(null)
    expect(await activeProfileDocument('nobody')).toBeNull()
  })

  it('fails closed when the stored document no longer parses', async () => {
    // A document that has lost a source URL is not a page with one missing
    // link; it is a page making a statement nobody can check.
    sqlOneMock.mockResolvedValue({
      revision_id: REVISION_ID,
      document: { schemaVersion: 'profile-document/1', sections: 'not a list' },
      published_at: new Date(),
    })

    expect(await activeProfileDocument('example-agent')).toBeNull()
  })
})

/**
 * The listing read path.
 *
 * It returns documents rather than slugs on purpose. A slug list can only say
 * that a pointer exists, which is not the same question the public route
 * answers — the route also refuses an unparseable document and a revision with
 * nothing current left in it. Anything that links or indexes a profile has to
 * apply the route's rule, and it cannot do that without the document.
 */
describe('activeProfileDocuments — the listing read path', () => {
  it('returns the parsed document for every active published revision', async () => {
    sqlMock.mockResolvedValue([
      {
        revision_id: REVISION_ID,
        document: documentFor([claim()]),
        published_at: new Date('2026-08-05T00:00:00.000Z'),
      },
    ])

    const actives = await activeProfileDocuments()
    expect(actives).toHaveLength(1)
    expect(actives[0]?.revisionId).toBe(REVISION_ID)
    expect(actives[0]?.document.platform.slug).toBe('example-agent')
  })

  it('applies the same visibility filters as the single-profile read, and no others', async () => {
    sqlMock.mockResolvedValue([])
    await activeProfileDocuments()

    const text = String(sqlMock.mock.calls[0]?.[0])
    expect(text).toMatch(/FROM profile_active_revisions/)
    expect(text).toContain("p.status = 'published'")
    expect(text).toContain('p.withdrawn_at IS NULL')
    expect(text).toContain("r.state = 'published'")
    expect(text).not.toMatch(/\bclaims\b|\bsources\b|claim_conflicts/)
  })

  it('drops a row whose stored document no longer parses instead of failing the list', async () => {
    // One corrupt revision must not empty the directory. It is excluded on
    // exactly the grounds the route excludes it, and the rest still list.
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    sqlMock.mockResolvedValue([
      {
        revision_id: REVISION_ID,
        document: { schemaVersion: 'profile-document/1', sections: 'not a list' },
        published_at: new Date(),
      },
      {
        revision_id: REVISION_ID,
        document: documentFor([claim()]),
        published_at: new Date('2026-08-05T00:00:00.000Z'),
      },
    ])

    const actives = await activeProfileDocuments()
    expect(actives).toHaveLength(1)
    expect(consoleError).toHaveBeenCalled()
    consoleError.mockRestore()
  })
})
