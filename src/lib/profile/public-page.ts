/**
 * The view model behind /agents/[slug]/.
 *
 * SPEC.md rev 2.3 §12.4 makes the public profile the narrowest surface in the
 * system, and §10.5 makes it the only one that reads from an immutable,
 * human-approved revision. This module is where those two rules become a
 * concrete page: it takes the active revision, applies the request-time safety
 * layer, and returns exactly the fields a template may render.
 *
 * Everything the page decides is decided here rather than in the route, for two
 * reasons. The route is a server component and cannot be unit-tested in this
 * repository's Node test environment, so logic living there would be asserted
 * only by a browser run. And the decisions are the security boundary — what is
 * withheld, what is disclosed, what is linked — which is not a category of code
 * that should be reachable only through JSX.
 *
 * The type `PublicProfileView` is the boundary. It is built by copying named
 * fields out of the document, never by spreading it, so a field added to the
 * document later cannot arrive on the page by default. That is the structural
 * half of "no unsupported public statement"; the publication gate is the other.
 */
import { claimStaleness } from '../evidence/publication'
import type { ProfileSectionKey } from './document'
import { renderProfile, type ProfileFact } from './document'
import {
  activeProfileDocument,
  activeProfileDocuments,
  type ActiveProfile,
} from './revisions'

/**
 * The slug shape the public URL space contains.
 *
 * `platforms.slug` carries a UNIQUE constraint but no format check, so this is
 * asserted at the edge instead. It is not primarily an injection defence —
 * every query in ../db is parameterised — but a way to answer a malformed URL
 * without a database round trip, and to keep the set of URLs the site can serve
 * describable.
 */
const PROFILE_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export const MAX_PROFILE_SLUG_LENGTH = 96

export function isValidProfileSlug(slug: string): boolean {
  return slug.length <= MAX_PROFILE_SLUG_LENGTH && PROFILE_SLUG_PATTERN.test(slug)
}

export function profilePath(slug: string): string {
  return `/agents/${slug}/`
}

// ---------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------

export type PublicProfileNoticeKind = 'conflict' | 'reverification' | 'expiring'

/**
 * A disclosure shown above the facts.
 *
 * These are not error states. Each one says something the page would otherwise
 * be quietly hiding: that a fact is held back over a source disagreement, that
 * one has passed its re-verification date, that one is about to. A reader who
 * is told a price is being re-checked knows more than one shown a page that
 * simply omits the price.
 */
export type PublicProfileNotice = {
  kind: PublicProfileNoticeKind
  title: string
  detail: string
}

export type PublicProfileFact = {
  claimId: string
  label: string
  statement: string
  value: string | null
  sourceUrl: string
  sourceHost: string
  sourceTitle: string | null
  sourcePublisher: string | null
  verifiedAt: string
  verifiedLabel: string
  expiresAt: string
  expiresLabel: string
  freshness: 'fresh' | 'expiring'
}

export type PublicProfileSection = {
  key: ProfileSectionKey
  title: string
  facts: PublicProfileFact[]
  hasFacts: boolean
  /** Facts inside the revision this request is withholding as out of date. */
  withheldCount: number
  unknownText: string
}

export type PublicProfileSource = {
  url: string
  host: string
  title: string | null
  publisher: string | null
  capturedAt: string
  capturedLabel: string
  contentSha256: string
  claimCount: number
}

export type PublicProfileView = {
  slug: string
  name: string
  vendor: string | null
  homepageUrl: string | null
  canonicalPath: string
  revisionId: string
  publishedAt: string
  publishedLabel: string
  sections: PublicProfileSection[]
  sources: PublicProfileSource[]
  notices: PublicProfileNotice[]
  evidence: {
    factCount: number
    sourceCount: number
    newestVerifiedLabel: string | null
    oldestVerifiedLabel: string | null
  }
  /**
   * Approved facts held back over a source disagreement.
   *
   * Carried as a number as well as a notice because the directory has to
   * disclose it on a card, where there is no room for the sentence — and
   * because a listing that recomputed it from the notice text would be reading
   * prose to decide what to publish.
   */
  withheldConflictCount: number
  isFullyCurrent: boolean
}

/**
 * What a listing may say about a profile.
 *
 * A summary is not a shortened view: it is a separate, smaller set of fields
 * copied out by name. A directory card states how much evidence stands behind a
 * page and how current it is — never a fact about the product, which belongs on
 * the profile with its source next to it.
 */
export type PublicProfileSummary = {
  slug: string
  name: string
  vendor: string | null
  path: string
  factCount: number
  sourceCount: number
  publishedAt: string
  publishedLabel: string
  newestVerifiedLabel: string | null
  withheldConflictCount: number
  isFullyCurrent: boolean
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

function formatDate(iso: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(iso))
}

/**
 * The host a source link points at, or null when the URL is not one a page may
 * link to.
 *
 * Returning null for anything that is not http(s) is what makes this function
 * the place the scheme is checked: a fact whose source cannot be linked is
 * dropped by the caller rather than rendered with a dead or dangerous href.
 * `parseProfileDocument` already rejects such a document, so reaching this
 * branch means something bypassed it — which is precisely when a second check
 * earns its keep.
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

// ---------------------------------------------------------------------------
// Building the view
// ---------------------------------------------------------------------------

function toPublicFact(fact: ProfileFact, now: Date): PublicProfileFact | null {
  const host = linkableHost(fact.sourceUrl)
  if (!host) return null

  const staleness = claimStaleness({ expiresAt: new Date(fact.expiresAt) }, now)
  if (staleness === 'expired') return null

  return {
    claimId: fact.claimId,
    label: fact.label,
    statement: fact.statement,
    value: fact.value,
    sourceUrl: fact.sourceUrl,
    sourceHost: host,
    sourceTitle: fact.sourceTitle,
    sourcePublisher: fact.sourcePublisher,
    verifiedAt: fact.verifiedAt,
    verifiedLabel: formatDate(fact.verifiedAt),
    expiresAt: fact.expiresAt,
    expiresLabel: formatDate(fact.expiresAt),
    freshness: staleness,
  }
}

function noticesFor(args: {
  conflicted: number
  withheldExpired: number
  expiring: number
}): PublicProfileNotice[] {
  const notices: PublicProfileNotice[] = []

  if (args.conflicted > 0) {
    notices.push({
      kind: 'conflict',
      title: 'Some facts are withheld',
      detail:
        `${args.conflicted} approved ${args.conflicted === 1 ? 'fact is' : 'facts are'} ` +
        'held back because two captured sources disagree. Nothing is published until ' +
        'the disagreement is resolved against the sources.',
    })
  }

  if (args.withheldExpired > 0) {
    notices.push({
      kind: 'reverification',
      title: 'Re-verification in progress',
      detail:
        `${args.withheldExpired} ${args.withheldExpired === 1 ? 'fact has' : 'facts have'} ` +
        'passed the date we last confirmed them against their source, so they are not ' +
        'shown. They return once re-verified.',
    })
  }

  if (args.expiring > 0) {
    notices.push({
      kind: 'expiring',
      title: 'Re-verification due soon',
      detail:
        `${args.expiring} ${args.expiring === 1 ? 'fact is' : 'facts are'} ` +
        'within two weeks of its re-verification date. Each still shows the date it was ' +
        'last confirmed against its source.',
    })
  }

  return notices
}

/**
 * Turns an active revision into the page.
 *
 * Pure, and separate from `loadPublicProfile`, so every rule above can be
 * exercised without a database. `renderProfile` has already applied the
 * request-time expiry layer of §10.5; this adds the link check, the labels, and
 * the disclosures, and drops everything else the document carries.
 */
export function toPublicProfileView(
  active: ActiveProfile,
  now: Date = new Date(),
): PublicProfileView {
  const rendered = renderProfile(active.document, now)
  const { platform, evidence } = active.document

  let factCount = 0
  let expiring = 0
  let withheldExpired = 0

  const sections: PublicProfileSection[] = rendered.sections.map((section) => {
    const facts: PublicProfileFact[] = []
    let withheldCount = section.withheldCount

    for (const fact of section.facts) {
      const publicFact = toPublicFact(fact, now)
      if (!publicFact) {
        // Reached only for a source URL that survived schema validation and is
        // still not linkable. Counted as withheld: the reader is told a fact is
        // missing rather than shown one it cannot check.
        withheldCount += 1
        continue
      }
      if (publicFact.freshness === 'expiring') expiring += 1
      facts.push(publicFact)
      factCount += 1
    }

    withheldExpired += section.withheldCount

    return {
      key: section.key,
      title: section.title,
      facts,
      hasFacts: facts.length > 0,
      withheldCount,
      unknownText: section.unknownText,
    }
  })

  const sources: PublicProfileSource[] = active.document.sources.flatMap((source) => {
    const host = linkableHost(source.url)
    if (!host) return []
    return [
      {
        url: source.url,
        host,
        title: source.title,
        publisher: source.publisher,
        capturedAt: source.capturedAt,
        capturedLabel: formatDate(source.capturedAt),
        contentSha256: source.contentSha256,
        claimCount: source.claimCount,
      },
    ]
  })

  const publishedAt = active.publishedAt.toISOString()

  return {
    slug: platform.slug,
    name: platform.name,
    vendor: platform.vendor,
    homepageUrl: platform.homepageUrl,
    canonicalPath: profilePath(platform.slug),
    revisionId: active.revisionId,
    publishedAt,
    publishedLabel: formatDate(publishedAt),
    sections,
    sources,
    notices: noticesFor({
      conflicted: rendered.warnings.conflictedClaims,
      withheldExpired,
      expiring,
    }),
    withheldConflictCount: rendered.warnings.conflictedClaims,
    evidence: {
      factCount,
      sourceCount: sources.length,
      newestVerifiedLabel: evidence.newestVerifiedAt
        ? formatDate(evidence.newestVerifiedAt)
        : null,
      oldestVerifiedLabel: evidence.oldestVerifiedAt
        ? formatDate(evidence.oldestVerifiedAt)
        : null,
    },
    isFullyCurrent:
      rendered.isFullyCurrent && withheldExpired === 0 && factCount === rendered.factCount,
  }
}

// ---------------------------------------------------------------------------
// The publishability rule
// ---------------------------------------------------------------------------

/**
 * The view for an active revision, or null when it may not be public today.
 *
 * This is the single rule behind three surfaces: the route serves what this
 * returns, the directory links it, and the sitemap indexes it. Keeping it in
 * one function is not tidiness — a listing built on a looser rule (say, "a
 * revision is pointed at") would link and submit URLs that the route answers
 * with 404, which is a crawler being told a page exists that does not.
 *
 * A revision whose every fact has expired is still approved and still active,
 * but there is nothing in it that may be stated today. Publishing the shell —
 * every section reading "Not publicly confirmed." — would present the absence
 * of current evidence as a finding about the product. A source disagreement is
 * different, and deliberately not disqualifying: the rest of the page is still
 * supported, so the profile stays public and says what it is holding back.
 */
export function publishableProfileView(
  active: ActiveProfile,
  now: Date = new Date(),
): PublicProfileView | null {
  const view = toPublicProfileView(active, now)
  if (view.evidence.factCount === 0) return null
  return view
}

function toSummary(view: PublicProfileView): PublicProfileSummary {
  return {
    slug: view.slug,
    name: view.name,
    vendor: view.vendor,
    path: view.canonicalPath,
    factCount: view.evidence.factCount,
    sourceCount: view.evidence.sourceCount,
    publishedAt: view.publishedAt,
    publishedLabel: view.publishedLabel,
    newestVerifiedLabel: view.evidence.newestVerifiedLabel,
    withheldConflictCount: view.withheldConflictCount,
    isFullyCurrent: view.isFullyCurrent,
  }
}

/**
 * Every profile a page may link to, in slug order.
 *
 * The directory and the sitemap both render from this, so both inherit the
 * route's rule and the same degradation. An unreachable database yields an
 * empty list rather than an exception: the directory falls back to the static
 * content it already had, and the sitemap to its static paths. Losing the
 * profile links for the duration of an outage is a smaller failure than a
 * directory that 500s or a build that cannot emit a sitemap — and neither
 * surface may guess at profiles it cannot confirm.
 */
export async function listPublicProfiles(
  now: Date = new Date(),
): Promise<PublicProfileSummary[]> {
  let actives: ActiveProfile[]
  try {
    actives = await activeProfileDocuments()
  } catch (error) {
    console.error('[profile] could not list active profiles; serving none', { error })
    return []
  }

  return actives.flatMap((active) => {
    const view = publishableProfileView(active, now)
    return view ? [toSummary(view)] : []
  })
}

/**
 * The profile for a slug, or null when there is no page to serve.
 *
 * Null covers every reason a profile is unavailable — never published,
 * withdrawn, superseded, stored in a shape that no longer validates, a slug
 * outside the URL space, or a database the site cannot reach — because the
 * route's answer to all of them is the same 404. Distinguishing them in the
 * response would tell an anonymous visitor which platforms exist in an
 * unpublished state, which is editorial information.
 *
 * The database error is caught rather than propagated. An outage is not
 * evidence that a page exists, and a 500 carrying a connection string fragment
 * into an error boundary is a worse outcome than a 404.
 */
export async function loadPublicProfile(
  slug: string,
  now: Date = new Date(),
): Promise<PublicProfileView | null> {
  if (!isValidProfileSlug(slug)) return null

  let active: ActiveProfile | null
  try {
    active = await activeProfileDocument(slug)
  } catch (error) {
    console.error('[profile] could not read the active profile; serving 404', {
      slug,
      error,
    })
    return null
  }

  if (!active) return null

  return publishableProfileView(active, now)
}
