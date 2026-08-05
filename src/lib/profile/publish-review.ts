/**
 * The view model behind /admin/platforms/[id]/publish/.
 *
 * This is the screen where a person takes responsibility for a public
 * statement. SPEC.md rev 2.3 §10.5 makes that approval the only way a profile
 * reaches the web, which means the screen has one job: show the operator
 * everything the revision will say, and everything it will not, before they
 * decide.
 *
 * It is deliberately not the public view with an approve button bolted on. The
 * public view is built to *withhold* — ../profile/public-page.ts drops an
 * expired fact, and rightly so, because a reader must not see a price that has
 * gone unverified. Reusing it here would show the reviewer less than the
 * document contains and let them approve a page they had not actually read.
 * So this module renders the whole draft and labels each fact's freshness
 * instead.
 *
 * What it still refuses to carry is the reviewer-only material inside a claim:
 * the source excerpt and the private R2 storage key never enter the document in
 * the first place (see ./document.ts), and nothing here reaches past the
 * document to fetch them.
 *
 * As with the public page, the decisions live here rather than in the route.
 * The route is a server component that this repository's Node test environment
 * cannot render, and "what does the operator see before publishing" is not a
 * question that should be answerable only by reading JSX.
 */
import { sqlOne, sql } from '../db'
import { claimStaleness, type Staleness } from '../evidence/publication'
import {
  parseProfileDocument,
  type ProfileDocument,
  type ProfileFact,
  type ProfileSectionKey,
} from './document'
import { profilePath } from './public-page'

// ---------------------------------------------------------------------------
// The confirmation
// ---------------------------------------------------------------------------

/**
 * Whether the operator's typed confirmation authorises publishing this platform.
 *
 * The expected value is the platform's own slug, and it is derived server-side
 * from the revision rather than posted alongside it. A hidden field would make
 * the answer travel with the question, which turns a deliberate act into a
 * checkbox that the browser has already ticked.
 *
 * Case and surrounding whitespace are forgiven because neither is evidence of
 * intent. An empty expectation matches nothing: a platform whose slug could not
 * be read must not become a platform where any input is accepted.
 */
export function matchesPublishConfirmation(input: string, platformSlug: string): boolean {
  const expected = platformSlug.trim().toLowerCase()
  if (expected === '') return false
  return input.trim().toLowerCase() === expected
}

/** Instruction shown next to the confirmation field, and in the refusal message. */
export function publishConfirmationHint(platformSlug: string): string {
  return `Type the platform slug — ${platformSlug} — to confirm you have reviewed this revision.`
}

// ---------------------------------------------------------------------------
// The draft under review
// ---------------------------------------------------------------------------

export type PublishReviewFact = {
  claimId: string
  label: string
  statement: string
  value: string | null
  sourceUrl: string
  sourceHost: string
  sourceTitle: string | null
  sourcePublisher: string | null
  verifiedLabel: string
  expiresLabel: string
  freshness: Staleness
}

export type PublishReviewSection = {
  key: ProfileSectionKey
  title: string
  facts: PublishReviewFact[]
  hasFacts: boolean
  unknownText: string
}

export type PublishReviewSource = {
  url: string
  host: string
  title: string | null
  publisher: string | null
  capturedLabel: string
  contentSha256: string
  claimCount: number
}

export type PublishReviewDraft = {
  revisionId: string
  claimSetSha256: string
  builtLabel: string
  platformName: string
  platformSlug: string
  publicPath: string
  sections: PublishReviewSection[]
  sources: PublishReviewSource[]
  factCount: number
  /** Facts that would actually appear on the public page today. */
  publishableFactCount: number
  freshness: { fresh: number; expiring: number; expired: number }
  /** What the publication gate held back when the revision was built. */
  withheld: { conflicted: number; expired: number }
  /**
   * Things true of this draft that the operator should weigh before approving.
   *
   * Advisory, not a gate. The rules that may refuse a publication live in
   * ./revisions.ts and are enforced inside the transaction; restating them here
   * as a second, weaker rulebook would create exactly the divergence that makes
   * one of the two wrong.
   */
  warnings: string[]
}

export type PublishReviewRevision = {
  revisionId: string
  claimSetSha256: string
  createdAt: Date
  document: ProfileDocument
}

function formatDate(iso: string | Date): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(typeof iso === 'string' ? new Date(iso) : iso)
}

/**
 * The host a link points at, or null when the URL is not one this screen may
 * render as a link.
 *
 * `parseProfileDocument` already rejects a non-http(s) source, so reaching the
 * null branch means something bypassed it — which is when a second check earns
 * its keep. An operator clicking through to verify a source is the one reader
 * guaranteed to follow every link on the page.
 */
function linkableHost(url: string): string | null {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.hostname.replace(/^www\./, '')
  } catch {
    return null
  }
}

function toReviewFact(fact: ProfileFact, now: Date): PublishReviewFact | null {
  const host = linkableHost(fact.sourceUrl)
  if (!host) return null

  return {
    claimId: fact.claimId,
    label: fact.label,
    statement: fact.statement,
    value: fact.value,
    sourceUrl: fact.sourceUrl,
    sourceHost: host,
    sourceTitle: fact.sourceTitle,
    sourcePublisher: fact.sourcePublisher,
    verifiedLabel: formatDate(fact.verifiedAt),
    expiresLabel: formatDate(fact.expiresAt),
    freshness: claimStaleness({ expiresAt: new Date(fact.expiresAt) }, now),
  }
}

function warningsFor(args: {
  publishableFactCount: number
  expired: number
  expiring: number
  conflicted: number
}): string[] {
  const warnings: string[] = []

  if (args.publishableFactCount === 0) {
    warnings.push(
      'Every fact in this revision has passed its re-verification date, so publishing it ' +
        'would not produce a page — the public route serves nothing when a profile has no ' +
        'current fact left to state. Re-verify the evidence first.',
    )
  } else if (args.expired > 0) {
    warnings.push(
      `${args.expired} ${args.expired === 1 ? 'fact has' : 'facts have'} passed the date ` +
        'they were last confirmed against a source. They are frozen into this revision but ' +
        'withheld from readers, so the published page will be shorter than what is shown here.',
    )
  }

  if (args.conflicted > 0) {
    warnings.push(
      `${args.conflicted} approved ${args.conflicted === 1 ? 'fact is' : 'facts are'} ` +
        'held back because two captured sources disagree. The page will disclose the ' +
        'count; it will not state the facts.',
    )
  }

  if (args.expiring > 0) {
    warnings.push(
      `${args.expiring} ${args.expiring === 1 ? 'fact is' : 'facts are'} within two weeks ` +
        'of re-verification and will drop off the page when that date passes.',
    )
  }

  return warnings
}

/**
 * Turns a draft revision into the review screen. Pure, so every rule above is
 * testable without Postgres.
 */
export function toPublishReviewDraft(
  revision: PublishReviewRevision,
  now: Date = new Date(),
): PublishReviewDraft {
  const { document } = revision

  let factCount = 0
  let fresh = 0
  let expiring = 0
  let expired = 0

  const sections: PublishReviewSection[] = document.sections.map((section) => {
    const facts: PublishReviewFact[] = []

    for (const fact of section.facts) {
      const reviewFact = toReviewFact(fact, now)
      // A fact whose source cannot be linked is dropped rather than shown
      // without one: an operator cannot verify a statement they cannot follow.
      if (!reviewFact) continue

      if (reviewFact.freshness === 'expired') expired += 1
      else if (reviewFact.freshness === 'expiring') expiring += 1
      else fresh += 1

      facts.push(reviewFact)
      factCount += 1
    }

    return {
      key: section.key,
      title: section.title,
      facts,
      hasFacts: facts.length > 0,
      unknownText: section.unknownText,
    }
  })

  const sources: PublishReviewSource[] = document.sources.flatMap((source) => {
    const host = linkableHost(source.url)
    if (!host) return []
    return [
      {
        url: source.url,
        host,
        title: source.title,
        publisher: source.publisher,
        capturedLabel: formatDate(source.capturedAt),
        contentSha256: source.contentSha256,
        claimCount: source.claimCount,
      },
    ]
  })

  const publishableFactCount = fresh + expiring

  return {
    revisionId: revision.revisionId,
    claimSetSha256: revision.claimSetSha256,
    builtLabel: formatDate(revision.createdAt),
    platformName: document.platform.name,
    platformSlug: document.platform.slug,
    publicPath: profilePath(document.platform.slug),
    sections,
    sources,
    factCount,
    publishableFactCount,
    freshness: { fresh, expiring, expired },
    withheld: { ...document.withheld },
    warnings: warningsFor({
      publishableFactCount,
      expired,
      expiring,
      conflicted: document.withheld.conflicted,
    }),
  }
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export type PublishReviewPlatform = {
  id: string
  slug: string
  name: string
  vendor: string | null
  status: string
  withdrawnAt: Date | null
}

export type PublishReviewActive = {
  revisionId: string
  publishedLabel: string
  hasPredecessor: boolean
}

export type PublishReviewPage = {
  platform: PublishReviewPlatform
  /** The newest draft, ready to be approved, or null when none has been built. */
  draft: PublishReviewDraft | null
  /**
   * Why the newest draft could not be shown. A stored document that no longer
   * satisfies its schema is reported rather than partially rendered — a revision
   * missing the source behind a statement is not a rendering problem, it is an
   * unsupported public statement waiting to be approved.
   */
  draftIssues: string[] | null
  active: PublishReviewActive | null
}

/**
 * The platform slug a revision would publish, read from the revision itself.
 *
 * This is what the operator's confirmation is checked against, so it is
 * deliberately derived from the revision id in the request rather than from any
 * other field the request carries.
 */
export async function publishConfirmationTarget(
  revisionId: string,
): Promise<{ platformId: string; platformSlug: string } | null> {
  const row = await sqlOne<{ platform_id: string; slug: string }>(
    `SELECT r.platform_id, p.slug
       FROM profile_revisions r
       JOIN platforms p ON p.id = r.platform_id
      WHERE r.id = $1`,
    [revisionId],
  )
  return row ? { platformId: row.platform_id, platformSlug: row.slug } : null
}

/** A platform's slug, for addressing the public path it owns. */
export async function platformSlugById(platformId: string): Promise<string | null> {
  const row = await sqlOne<{ slug: string }>(`SELECT slug FROM platforms WHERE id = $1`, [
    platformId,
  ])
  return row?.slug ?? null
}

/**
 * Everything the review screen needs for one platform, or null when there is no
 * such platform.
 *
 * Errors are not caught here. The public surfaces degrade quietly because a
 * visitor cannot fix a database, but the operator is precisely the person who
 * can — and a publication screen that renders an empty draft during an outage
 * would invite an approval of nothing.
 */
export async function loadPublishReview(
  platformId: string,
  now: Date = new Date(),
): Promise<PublishReviewPage | null> {
  const platformRow = await sqlOne<{
    id: string
    slug: string
    name: string
    vendor: string | null
    status: string
    withdrawn_at: Date | null
  }>(
    `SELECT id, slug, name, vendor, status, withdrawn_at
       FROM platforms WHERE id = $1`,
    [platformId],
  )

  if (!platformRow) return null

  const [draftRows, activeRows] = await Promise.all([
    sql<{
      id: string
      claim_set_sha256: string
      created_at: Date
      document: unknown
    }>(
      `SELECT id, claim_set_sha256, created_at, document
         FROM profile_revisions
        WHERE platform_id = $1 AND state = 'draft'
        ORDER BY created_at DESC
        LIMIT 1`,
      [platformId],
    ),
    sql<{
      revision_id: string
      previous_revision_id: string | null
      published_at: Date | null
    }>(
      `SELECT a.revision_id, a.previous_revision_id, r.published_at
         FROM profile_active_revisions a
         JOIN profile_revisions r ON r.id = a.revision_id
        WHERE a.platform_id = $1`,
      [platformId],
    ),
  ])

  const platform: PublishReviewPlatform = {
    id: platformRow.id,
    slug: platformRow.slug,
    name: platformRow.name,
    vendor: platformRow.vendor,
    status: platformRow.status,
    withdrawnAt: platformRow.withdrawn_at,
  }

  const activeRow = activeRows[0]
  const active: PublishReviewActive | null = activeRow
    ? {
        revisionId: activeRow.revision_id,
        publishedLabel: activeRow.published_at
          ? formatDate(activeRow.published_at)
          : 'unknown',
        hasPredecessor: activeRow.previous_revision_id !== null,
      }
    : null

  const draftRow = draftRows[0]
  if (!draftRow) {
    return { platform, draft: null, draftIssues: null, active }
  }

  const parsed = parseProfileDocument(draftRow.document)
  if (!parsed.ok) {
    console.error('[publish-review] stored draft failed validation; withholding it', {
      platformId,
      revisionId: draftRow.id,
      issues: parsed.issues,
    })
    return {
      platform,
      draft: null,
      draftIssues: parsed.issues.map(
        (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
      ),
      active,
    }
  }

  return {
    platform,
    draft: toPublishReviewDraft(
      {
        revisionId: draftRow.id,
        claimSetSha256: draftRow.claim_set_sha256,
        createdAt: draftRow.created_at,
        document: parsed.value,
      },
      now,
    ),
    draftIssues: null,
    active,
  }
}
