/**
 * Publication: turning approved claims into a version the public can see, and
 * being able to take it back.
 *
 * SPEC.md rev 2.3 §10.5 describes publication as a sequence, and the order is
 * the safety property:
 *
 *   lock the approved claim set
 *     → create an immutable revision           (createProfileRevision, 'draft')
 *       → a human approves it                  (publishProfileRevision)
 *         → atomically switch the pointer      (profile_active_revisions)
 *           → reversible to the predecessor    (rollbackProfile)
 *
 * Nothing here decides what may be said — ../evidence/publication.ts already
 * did that, and this module calls it rather than restating it. What this module
 * adds is that the decision is frozen: a revision is built once, from a claim
 * set whose digest is recorded, and publication re-derives that digest against
 * the live gate before activating. A claim withdrawn, expired, or thrown into
 * conflict between building and approving therefore blocks the publication
 * instead of riding along inside a document that was true an hour ago.
 *
 * `activeProfileDocument` is the only read path a public page uses, and it
 * touches neither `claims` nor `sources`. An unapproved claim has no route to a
 * public page even if every filter in the application were removed.
 */
import { sql, sqlOne, transaction } from '../db'
import { publishableClaims } from '../evidence/publication'
import {
  buildProfileDocument,
  claimSetSha256,
  parseProfileDocument,
  PROFILE_GENERATOR_VERSION,
  type ProfileDocument,
} from './document'

export class ProfileError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'not_found'
      | 'not_publishable'
      | 'no_evidence'
      | 'invalid_state'
      | 'claim_set_changed'
      | 'no_predecessor',
    readonly detail?: unknown,
  ) {
    super(message)
    this.name = 'ProfileError'
  }
}

type PlatformRow = {
  id: string
  slug: string
  name: string
  vendor: string | null
  homepage_url: string | null
  status: string
  withdrawn_at: Date | null
}

const PLATFORM_SELECT = `
  SELECT id, slug, name, vendor, homepage_url, status, withdrawn_at
    FROM platforms
   WHERE id = $1
   FOR UPDATE`

/**
 * `platforms.status = 'published'` means an operator has approved this platform
 * for publication at all; the active pointer decides what the public actually
 * sees. Both must hold, at build time and again at activation time, so a
 * platform withdrawn mid-flight cannot be published by a revision that was
 * already in progress.
 */
function assertPublishablePlatform(platform: PlatformRow | undefined): PlatformRow {
  if (!platform) {
    throw new ProfileError('Platform not found.', 'not_found')
  }
  if (platform.status !== 'published' || platform.withdrawn_at !== null) {
    throw new ProfileError(
      `Platform ${platform.slug} is ${platform.status}, so no profile of it may be published.`,
      'not_publishable',
    )
  }
  return platform
}

// ---------------------------------------------------------------------------
// Building a revision
// ---------------------------------------------------------------------------

export type CreateRevisionOutcome = {
  revisionId: string
  claimSetSha256: string
  document: ProfileDocument
}

/**
 * Builds a draft revision from the platform's currently publishable claims.
 *
 * Draft, always. Creating and activating in one step would mean a profile could
 * reach the public without a person having looked at it, which is the single
 * thing this pipeline exists to prevent.
 */
export async function createProfileRevision(args: {
  platformId: string
  actorId: string
}): Promise<CreateRevisionOutcome> {
  return transaction(async (client) => {
    const { rows } = await client.query<PlatformRow>(PLATFORM_SELECT, [args.platformId])
    const platform = assertPublishablePlatform(rows[0])

    const claims = await publishableClaims(args.platformId)
    if (claims.length === 0) {
      throw new ProfileError(
        `Platform ${platform.slug} has no publishable claims; there is nothing to publish.`,
        'no_evidence',
      )
    }

    // What the gate held back, so the page can disclose it rather than simply
    // saying less than it might have.
    const { rows: withheldRows } = await client.query<{ conflicted: string; expired: string }>(
      `SELECT
         (SELECT count(*) FROM claims c
           WHERE c.platform_id = $1
             AND c.review_state = 'approved'
             AND c.withdrawn_at IS NULL
             AND EXISTS (SELECT 1 FROM claim_conflicts cc
                          WHERE cc.resolved_at IS NULL
                            AND (cc.claim_a_id = c.id OR cc.claim_b_id = c.id))) AS conflicted,
         (SELECT count(*) FROM claims c
           WHERE c.platform_id = $1
             AND c.review_state = 'approved'
             AND c.withdrawn_at IS NULL
             AND c.expires_at <= now()) AS expired`,
      [args.platformId],
    )

    const document = buildProfileDocument({
      platform: {
        id: platform.id,
        slug: platform.slug,
        name: platform.name,
        vendor: platform.vendor,
        homepageUrl: platform.homepage_url,
      },
      claims,
      withheld: {
        conflicted: Number(withheldRows[0]?.conflicted ?? 0),
        expired: Number(withheldRows[0]?.expired ?? 0),
      },
    })

    const digest = claimSetSha256(document.claimIds)

    const { rows: inserted } = await client.query<{ id: string }>(
      `INSERT INTO profile_revisions
         (platform_id, schema_version, generator_version, document,
          claim_ids, claim_set_sha256, state, created_by)
       VALUES ($1, $2, $3, $4::jsonb, $5::uuid[], $6, 'draft', $7)
       RETURNING id`,
      [
        args.platformId,
        document.schemaVersion,
        document.generatorVersion,
        JSON.stringify(document),
        document.claimIds,
        digest,
        args.actorId,
      ],
    )

    const revisionId = inserted[0]?.id
    if (!revisionId) {
      throw new ProfileError('Revision insert returned no id.', 'invalid_state')
    }

    await client.query(
      `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, detail)
       VALUES ('user', $1, 'profile_revision.created', 'profile_revision', $2, $3::jsonb)`,
      [
        args.actorId,
        revisionId,
        JSON.stringify({
          platformId: args.platformId,
          claimCount: document.claimIds.length,
          claimSetSha256: digest,
          generatorVersion: PROFILE_GENERATOR_VERSION,
        }),
      ],
    )

    return { revisionId, claimSetSha256: digest, document }
  })
}

// ---------------------------------------------------------------------------
// Activating a revision
// ---------------------------------------------------------------------------

/**
 * Approves a draft revision and makes it the version the public sees.
 *
 * Everything happens in one transaction, ending in a single-row upsert of the
 * pointer: a reader is served either the outgoing revision or the incoming one,
 * never a half-published mixture of the two.
 *
 * The claim-set digest is re-derived here from the live publication gate. A
 * revision built ten minutes ago describes the evidence as it was ten minutes
 * ago; if a claim has since been withdrawn, expired, or fallen into conflict,
 * the digest no longer matches and publication is refused rather than shipping
 * a document the gate would now reject. Rebuilding is cheap; retracting a
 * published statement is not.
 */
export async function publishProfileRevision(args: {
  revisionId: string
  approverId: string
  note?: string
}): Promise<void> {
  await transaction(async (client) => {
    const { rows } = await client.query<{
      id: string
      platform_id: string
      state: string
      claim_set_sha256: string
    }>(
      `SELECT id, platform_id, state, claim_set_sha256
         FROM profile_revisions
        WHERE id = $1
        FOR UPDATE`,
      [args.revisionId],
    )

    const revision = rows[0]
    if (!revision) {
      throw new ProfileError(`Revision ${args.revisionId} not found.`, 'not_found')
    }
    if (revision.state !== 'draft') {
      throw new ProfileError(
        `Revision ${args.revisionId} is ${revision.state}; only a draft can be published.`,
        'invalid_state',
      )
    }

    const { rows: platformRows } = await client.query<PlatformRow>(PLATFORM_SELECT, [
      revision.platform_id,
    ])
    assertPublishablePlatform(platformRows[0])

    const current = await publishableClaims(revision.platform_id)
    const currentDigest = claimSetSha256(current.map((c) => c.id))
    if (currentDigest !== revision.claim_set_sha256) {
      throw new ProfileError(
        'The approved claim set changed after this revision was built. Rebuild it and review the diff before publishing.',
        'claim_set_changed',
        { builtFrom: revision.claim_set_sha256, now: currentDigest },
      )
    }

    const { rows: pointerRows } = await client.query<{ revision_id: string }>(
      `SELECT revision_id
         FROM profile_active_revisions
        WHERE platform_id = $1
        FOR UPDATE`,
      [revision.platform_id],
    )
    const outgoingId = pointerRows[0]?.revision_id ?? null

    // The outgoing revision must leave the 'published' state before the
    // incoming one enters it: profile_revisions_one_published_per_platform is a
    // unique index, so the reverse order would deadlock against itself.
    if (outgoingId) {
      await client.query(
        `UPDATE profile_revisions
            SET state = 'superseded', superseded_at = now()
          WHERE id = $1 AND state = 'published'`,
        [outgoingId],
      )
    }

    const { rows: publishedRows } = await client.query<{ id: string }>(
      `UPDATE profile_revisions
          SET state = 'published',
              approved_by = $2,
              published_at = now(),
              supersedes_revision_id = $3
        WHERE id = $1 AND state = 'draft'
        RETURNING id`,
      [args.revisionId, args.approverId, outgoingId],
    )
    if (!publishedRows[0]) {
      throw new ProfileError(
        `Revision ${args.revisionId} was no longer a draft when publication ran.`,
        'invalid_state',
      )
    }

    await client.query(
      `INSERT INTO profile_active_revisions
         (platform_id, revision_id, previous_revision_id, activated_at, activated_by)
       VALUES ($1, $2, $3, now(), $4)
       ON CONFLICT (platform_id) DO UPDATE
          SET revision_id = EXCLUDED.revision_id,
              previous_revision_id = EXCLUDED.previous_revision_id,
              activated_at = EXCLUDED.activated_at,
              activated_by = EXCLUDED.activated_by`,
      [revision.platform_id, args.revisionId, outgoingId, args.approverId],
    )

    await client.query(
      `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, detail)
       VALUES ('user', $1, 'profile.published', 'profile_revision', $2, $3::jsonb)`,
      [
        args.approverId,
        args.revisionId,
        JSON.stringify({
          platformId: revision.platform_id,
          supersededRevisionId: outgoingId,
          claimSetSha256: revision.claim_set_sha256,
          note: args.note ?? null,
        }),
      ],
    )
  })
}

// ---------------------------------------------------------------------------
// Reversing a publication
// ---------------------------------------------------------------------------

/**
 * Returns a platform's public profile to the revision it replaced (§10.5's
 * "reversible to the previous immutable profile").
 *
 * The predecessor is restored rather than rebuilt, because rebuilding would
 * produce whatever the evidence says now — which is not what "put it back"
 * means when the reason for rolling back is that the new document was wrong.
 * Its original `published_at` is left untouched: it records when that document
 * was first published, and the fact of the restoration belongs in the audit log
 * and on the pointer, not smeared over the revision's own history.
 *
 * Nothing is deleted. The rolled-back revision stays in the record, because the
 * corrections page has to be able to say what the site said and for how long.
 */
export async function rollbackProfile(args: {
  platformId: string
  actorId: string
  reason: string
}): Promise<{ restoredRevisionId: string; rolledBackRevisionId: string }> {
  return transaction(async (client) => {
    const { rows } = await client.query<{
      revision_id: string
      previous_revision_id: string | null
    }>(
      `SELECT revision_id, previous_revision_id
         FROM profile_active_revisions
        WHERE platform_id = $1
        FOR UPDATE`,
      [args.platformId],
    )

    const pointer = rows[0]
    if (!pointer) {
      throw new ProfileError(
        `Platform ${args.platformId} has no active profile to roll back.`,
        'not_found',
      )
    }
    if (!pointer.previous_revision_id) {
      throw new ProfileError(
        'This is the first published revision; there is no previous profile to return to. Withdraw the platform instead.',
        'no_predecessor',
      )
    }

    const { rows: predecessorRows } = await client.query<{
      id: string
      state: string
      supersedes_revision_id: string | null
    }>(
      `SELECT id, state, supersedes_revision_id
         FROM profile_revisions
        WHERE id = $1
        FOR UPDATE`,
      [pointer.previous_revision_id],
    )

    const predecessor = predecessorRows[0]
    if (!predecessor) {
      throw new ProfileError(
        `Predecessor revision ${pointer.previous_revision_id} not found.`,
        'not_found',
      )
    }

    // Vacate 'published' before restoring into it — the one-published-per-
    // platform unique index does not permit an overlap.
    await client.query(
      `UPDATE profile_revisions
          SET state = 'rolled_back', superseded_at = now()
        WHERE id = $1`,
      [pointer.revision_id],
    )

    await client.query(
      `UPDATE profile_revisions
          SET state = 'published', superseded_at = NULL
        WHERE id = $1
        RETURNING id`,
      [predecessor.id],
    )

    await client.query(
      `UPDATE profile_active_revisions
          SET revision_id = $2,
              previous_revision_id = $3,
              activated_at = now(),
              activated_by = $4
        WHERE platform_id = $1`,
      [args.platformId, predecessor.id, predecessor.supersedes_revision_id, args.actorId],
    )

    await client.query(
      `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, detail)
       VALUES ('user', $1, 'profile.rolled_back', 'profile_revision', $2, $3::jsonb)`,
      [
        args.actorId,
        pointer.revision_id,
        JSON.stringify({
          platformId: args.platformId,
          restoredRevisionId: predecessor.id,
          reason: args.reason,
        }),
      ],
    )

    return {
      restoredRevisionId: predecessor.id,
      rolledBackRevisionId: pointer.revision_id,
    }
  })
}

// ---------------------------------------------------------------------------
// The public read path
// ---------------------------------------------------------------------------

export type ActiveProfile = {
  revisionId: string
  document: ProfileDocument
  publishedAt: Date
}

/**
 * The active profile for a slug, or null.
 *
 * This query names `profile_active_revisions`, `profile_revisions`, and
 * `platforms` — and deliberately not `claims`, `sources`, or
 * `claim_conflicts`. A public page therefore cannot read editorial state even
 * by accident, which is the structural half of the promise that no unapproved
 * claim reaches the site; the publication gate is the logical half.
 *
 * A stored document that no longer satisfies its schema returns null rather
 * than being rendered partially. A page missing the source URL behind a
 * statement is not a page with a broken link — it is an unsupported public
 * statement, the one thing this project says it will never make.
 */
export async function activeProfileDocument(slug: string): Promise<ActiveProfile | null> {
  const row = await sqlOne<{
    revision_id: string
    document: unknown
    published_at: Date
  }>(
    `SELECT a.revision_id, r.document, r.published_at
       FROM profile_active_revisions a
       JOIN profile_revisions r ON r.id = a.revision_id
       JOIN platforms p ON p.id = a.platform_id
      WHERE p.slug = $1
        AND p.status = 'published'
        AND p.withdrawn_at IS NULL
        AND r.state = 'published'`,
    [slug],
  )

  if (!row) return null

  const parsed = parseProfileDocument(row.document)
  if (!parsed.ok) {
    console.error('[profile] stored document failed validation; withholding page', {
      slug,
      revisionId: row.revision_id,
      issues: parsed.issues,
    })
    return null
  }

  return {
    revisionId: row.revision_id,
    document: parsed.value,
    publishedAt: row.published_at,
  }
}

/**
 * Every active profile, for the surfaces that list them.
 *
 * Returns documents rather than slugs, and that is the whole point. A slug list
 * answers "is a revision pointed at?", which is not the question the directory
 * and the sitemap are really asking — they are promising that the URL they emit
 * resolves, and `activeProfileDocument`'s caller refuses a document that no
 * longer parses, while `loadPublicProfile` additionally refuses a revision with
 * nothing current left in it. Handing back the document lets one predicate
 * decide linkability, indexability, and what the route serves, so the three
 * cannot drift apart into links that 404.
 *
 * A row whose document fails validation is dropped, not thrown: one corrupt
 * revision must not empty the directory, and it is excluded on exactly the
 * grounds the route excludes it.
 */
export async function activeProfileDocuments(): Promise<ActiveProfile[]> {
  const rows = await sql<{
    revision_id: string
    document: unknown
    published_at: Date
  }>(
    `SELECT a.revision_id, r.document, r.published_at
       FROM profile_active_revisions a
       JOIN profile_revisions r ON r.id = a.revision_id
       JOIN platforms p ON p.id = a.platform_id
      WHERE p.status = 'published'
        AND p.withdrawn_at IS NULL
        AND r.state = 'published'
      ORDER BY p.slug`,
  )

  return rows.flatMap((row) => {
    const parsed = parseProfileDocument(row.document)
    if (!parsed.ok) {
      console.error('[profile] stored document failed validation; withholding listing', {
        revisionId: row.revision_id,
        issues: parsed.issues,
      })
      return []
    }
    return [
      {
        revisionId: row.revision_id,
        document: parsed.value,
        publishedAt: row.published_at,
      },
    ]
  })
}
