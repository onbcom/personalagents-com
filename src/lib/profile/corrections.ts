/**
 * The public corrections trail behind /corrections/.
 *
 * The site's one promise is that no public statement is unsupported. A promise
 * like that is only checkable if the site is also willing to say what it used
 * to state and no longer does — otherwise a retracted claim simply evaporates
 * and the record shows an unbroken run of correctness. migrations/0006 keeps
 * every revision for exactly this reason: "a page that was wrong must remain
 * readable in the record".
 *
 * The trail is built from the immutable revisions themselves, not from a
 * separate corrections table that could drift away from what was actually
 * served. A revision qualifies when it was genuinely published — `published_at`
 * is non-null, which the schema's approval-attributed constraint ties to a named
 * approver — and has since left the active pointer, in state 'superseded' or
 * 'rolled_back'. Drafts and rejected revisions were never public and are not
 * read here at all; there is no publication bypass in this module because there
 * is no publication in it.
 *
 * Two rules govern everything below.
 *
 * **It may not state a falsehood.** An unreadable database yields
 * `{ status: 'unavailable' }`, never an empty list. Rendering an outage as
 * "nothing has been corrected" would make this page — the one that exists to
 * admit error — the source of an unsupported claim about the site's own record.
 * The distinction is a type, not a convention, so a caller cannot collapse it
 * by accident.
 *
 * **It may expose only what was already public.** Statements and dates come out
 * of documents that were served to readers. Revision ids, claim ids, platform
 * ids, operator identities, and approval notes do not appear in the returned
 * shape at all, because a field that does not exist cannot be rendered by
 * mistake. The single audit field read is the rollback `reason`, which is
 * written to be public.
 */
import { sql } from '../db'
import { parseProfileDocument, type ProfileDocument } from './document'
import { listPublicProfiles, profilePath } from './public-page'

/** Cap on how much of the record one page renders. Truncation is disclosed. */
export const DEFAULT_CORRECTIONS_LIMIT = 100

// ---------------------------------------------------------------------------
// What changed
// ---------------------------------------------------------------------------

export type CorrectionChangeKind = 'removed' | 'revised' | 'added'

export type CorrectionChange = {
  kind: CorrectionChangeKind
  section: string
  label: string
  before: string | null
  after: string | null
}

type FactSummary = { section: string; label: string; statements: string[] }

/**
 * Indexes a document's facts by attribute.
 *
 * Attribute is the right key rather than claim id: a corrected fact is a *new*
 * claim about the same attribute, so keying by claim id would report every
 * correction as one withdrawal plus one unrelated addition, which is precisely
 * the shape that lets a site avoid admitting it changed its mind.
 */
function factsByAttribute(document: ProfileDocument): Map<string, FactSummary> {
  const index = new Map<string, FactSummary>()

  for (const section of document.sections) {
    for (const fact of section.facts) {
      const existing = index.get(fact.attribute)
      if (existing) {
        existing.statements.push(fact.statement)
      } else {
        index.set(fact.attribute, {
          section: section.title,
          label: fact.label,
          statements: [fact.statement],
        })
      }
    }
  }

  return index
}

function joinStatements(statements: string[]): string {
  return [...statements].sort().join(' ')
}

/**
 * What the site stopped saying, changed its mind about, and started saying.
 *
 * Ordered withdrawals first. A reader checking whether an error was corrected
 * is looking for what came down, and putting additions above it would bury the
 * admission under the improvement.
 */
export function diffProfileDocuments(
  before: ProfileDocument,
  after: ProfileDocument,
): CorrectionChange[] {
  const oldFacts = factsByAttribute(before)
  const newFacts = factsByAttribute(after)

  const removed: CorrectionChange[] = []
  const revised: CorrectionChange[] = []
  const added: CorrectionChange[] = []

  for (const [attribute, fact] of oldFacts) {
    const replacement = newFacts.get(attribute)
    if (!replacement) {
      removed.push({
        kind: 'removed',
        section: fact.section,
        label: fact.label,
        before: joinStatements(fact.statements),
        after: null,
      })
      continue
    }

    const was = joinStatements(fact.statements)
    const is = joinStatements(replacement.statements)
    if (was !== is) {
      revised.push({
        kind: 'revised',
        section: replacement.section,
        label: replacement.label,
        before: was,
        after: is,
      })
    }
  }

  for (const [attribute, fact] of newFacts) {
    if (oldFacts.has(attribute)) continue
    added.push({
      kind: 'added',
      section: fact.section,
      label: fact.label,
      before: null,
      after: joinStatements(fact.statements),
    })
  }

  const byLabel = (a: CorrectionChange, b: CorrectionChange) =>
    a.label.localeCompare(b.label)

  return [...removed.sort(byLabel), ...revised.sort(byLabel), ...added.sort(byLabel)]
}

// ---------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------

/** One row of the query below. Internal; never returned to a caller. */
export type CorrectionRow = {
  state: 'superseded' | 'rolled_back'
  slug: string
  name: string
  published_at: Date
  superseded_at: Date | null
  before_document: unknown
  after_document: unknown
  reason: string | null
}

export type CorrectionEntry = {
  /** Stable render key, built from public values so no internal id is needed. */
  key: string
  platformName: string
  /** Present only when a profile is being served for this platform today. */
  profilePath: string | null
  kindLabel: string
  publishedLabel: string
  removedLabel: string
  currentStatus: string
  /** The public reason for a reversal. Null for a routine replacement. */
  reason: string | null
  /** Null when the trail cannot determine what changed. */
  changes: CorrectionChange[] | null
  changeSummary: string
}

function formatDate(value: Date): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(value)
}

function describeChanges(changes: CorrectionChange[]): string {
  if (changes.length === 0) {
    return 'Re-published without any change to what was stated — the evidence behind it was confirmed again.'
  }

  const counts = { removed: 0, revised: 0, added: 0 }
  for (const change of changes) counts[change.kind] += 1

  const parts: string[] = []
  if (counts.removed > 0) {
    parts.push(`${counts.removed} statement${counts.removed === 1 ? '' : 's'} withdrawn`)
  }
  if (counts.revised > 0) {
    parts.push(`${counts.revised} corrected`)
  }
  if (counts.added > 0) {
    parts.push(`${counts.added} added`)
  }

  return `${parts.join(', ')}.`
}

/**
 * Turns one removed revision into a public entry.
 *
 * Every field is copied out by name from a document that was served to readers.
 * Nothing is spread, so a field added to the document later cannot arrive on
 * this page by default.
 */
export function toCorrectionEntry(
  row: CorrectionRow,
  linkableSlugs: ReadonlySet<string>,
): CorrectionEntry {
  const before = parseProfileDocument(row.before_document)
  const after =
    row.after_document === null || row.after_document === undefined
      ? null
      : parseProfileDocument(row.after_document)

  const rolledBack = row.state === 'rolled_back'
  const isLive = linkableSlugs.has(row.slug)

  let changes: CorrectionChange[] | null = null
  let changeSummary: string

  if (!after) {
    changeSummary =
      'The version that replaced this one is not in the record, so this page cannot say what changed.'
  } else if (!before.ok || !after.ok) {
    // A stored document that no longer satisfies its schema is not rendered
    // partially. The entry still stands: hiding a correction because its
    // document became unreadable would be the record quietly losing an
    // admission, which is worse than an incomplete one.
    changeSummary =
      'One of the two versions is stored in a form this page can no longer read, so it cannot say what changed.'
  } else {
    changes = diffProfileDocuments(before.value, after.value)
    changeSummary = describeChanges(changes)
  }

  return {
    key: `${row.slug}-${(row.superseded_at ?? row.published_at).toISOString()}`,
    platformName: row.name,
    profilePath: isLive ? profilePath(row.slug) : null,
    kindLabel: rolledBack
      ? 'Reversed — the profile was returned to the version it replaced'
      : 'Replaced by a newer version',
    publishedLabel: formatDate(row.published_at),
    removedLabel: row.superseded_at ? formatDate(row.superseded_at) : 'not recorded',
    currentStatus: isLive
      ? 'A current profile is published for this platform.'
      : 'No profile is published for this platform today.',
    // Only a reversal carries a public reason. An approval note is written for
    // the next operator, not for readers, and is never read into this shape.
    reason: rolledBack ? row.reason : null,
    changes,
    changeSummary,
  }
}

// ---------------------------------------------------------------------------
// The trail
// ---------------------------------------------------------------------------

export type CorrectionsTrail =
  | { status: 'ok'; entries: CorrectionEntry[]; truncated: boolean }
  | { status: 'unavailable' }

/**
 * Reads only revisions that were published and have since been removed.
 *
 * The replacement is resolved from the immutable records rather than guessed
 * from timestamps: a superseded revision was replaced by the one that declares
 * it as its predecessor, and a rolled-back revision was replaced by the one it
 * had itself superseded, because that is the revision a rollback restores.
 *
 * The only audit field read is the rollback reason. Actor ids, approval notes,
 * and claim digests stay in the log where they belong.
 */
const TRAIL_QUERY = `
  SELECT
    r.state,
    p.slug,
    p.name,
    r.published_at,
    r.superseded_at,
    r.document AS before_document,
    replacement.document AS after_document,
    reason.detail ->> 'reason' AS reason
  FROM profile_revisions r
  JOIN platforms p ON p.id = r.platform_id
  LEFT JOIN LATERAL (
    SELECT s.document
      FROM profile_revisions s
     WHERE (r.state = 'superseded'
            AND s.supersedes_revision_id = r.id
            AND s.published_at IS NOT NULL)
        OR (r.state = 'rolled_back' AND s.id = r.supersedes_revision_id)
     ORDER BY s.published_at ASC NULLS LAST
     LIMIT 1
  ) replacement ON TRUE
  LEFT JOIN LATERAL (
    SELECT a.detail
      FROM audit_log a
     WHERE a.entity_type = 'profile_revision'
       AND a.entity_id = r.id::text
       AND a.action = 'profile.rolled_back'
     ORDER BY a.occurred_at DESC
     LIMIT 1
  ) reason ON TRUE
  WHERE r.state IN ('superseded', 'rolled_back')
    AND r.published_at IS NOT NULL
  ORDER BY r.superseded_at DESC NULLS LAST, r.published_at DESC
  LIMIT $1`

export async function loadCorrections(
  limit: number = DEFAULT_CORRECTIONS_LIMIT,
): Promise<CorrectionsTrail> {
  let rows: CorrectionRow[]
  try {
    // One more than the limit, so truncation is observed rather than assumed.
    rows = await sql<CorrectionRow>(TRAIL_QUERY, [limit + 1])
  } catch (error) {
    console.error('[corrections] the record could not be read; declaring it unavailable', {
      error,
    })
    return { status: 'unavailable' }
  }

  // The linkable set is the same rule the profile route and the sitemap use, so
  // a link from this page cannot resolve to a 404. Losing it costs the links,
  // not the record — and never turns a correction into a false absence.
  let linkableSlugs: ReadonlySet<string> = new Set()
  try {
    linkableSlugs = new Set((await listPublicProfiles()).map((profile) => profile.slug))
  } catch (error) {
    console.error('[corrections] could not resolve linkable profiles; omitting links', {
      error,
    })
  }

  const truncated = rows.length > limit
  return {
    status: 'ok',
    entries: rows.slice(0, limit).map((row) => toCorrectionEntry(row, linkableSlugs)),
    truncated,
  }
}

// ---------------------------------------------------------------------------
// What the page says about the trail
// ---------------------------------------------------------------------------

export type CorrectionsSummary = {
  tone: 'none' | 'some' | 'unavailable'
  headline: string
  detail: string
}

/**
 * The sentence above the record.
 *
 * Kept here, and unit-tested, because it is the one place where an outage could
 * be turned into a claim. The 'unavailable' wording deliberately asserts
 * neither that corrections exist nor that they do not.
 */
export function correctionsSummary(trail: CorrectionsTrail): CorrectionsSummary {
  if (trail.status === 'unavailable') {
    return {
      tone: 'unavailable',
      headline: 'The corrections record could not be read just now',
      detail:
        'This is a temporary fault on our side. It is not a statement that there are no ' +
        'corrections, nor that there are any — the record simply cannot be reached from ' +
        'this page at the moment. Please try again shortly.',
    }
  }

  if (trail.entries.length === 0) {
    return {
      tone: 'none',
      headline: 'No published profile has been corrected or withdrawn yet',
      detail:
        'The record was read successfully and is empty. Every profile published so far is ' +
        'still the version that was approved.',
    }
  }

  const count = trail.entries.length
  return {
    tone: 'some',
    headline: `${count} published ${count === 1 ? 'version has' : 'versions have'} been corrected or withdrawn`,
    detail: trail.truncated
      ? `Showing the ${count} most recent. Each entry is a version this site served publicly and no longer does.`
      : 'Each entry is a version this site served publicly and no longer does.',
  }
}
