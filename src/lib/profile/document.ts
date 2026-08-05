/**
 * The profile document: everything a public platform page is allowed to say.
 *
 * SPEC.md rev 2.3 §12.4 draws the line this module implements. A public profile
 * is not a rendering of the research; it is a controlled synthesis of *approved
 * claims*. So the document is built from `PublishableClaim`s — rows that have
 * already passed the publication gate in ../evidence/publication.ts — and from
 * nothing else. There is no parameter here through which unreviewed text could
 * arrive, which is why the page cannot leak one.
 *
 * Two deliberate omissions:
 *
 *   * The claim's `sourceExcerpt` and its R2 `storageKey` are not copied into
 *     the document. The excerpt is a reviewer's working material and the key
 *     names a private object; a public page needs neither, and a field that
 *     does not exist cannot be rendered by accident.
 *   * The editorial sections of §6.1 — verdict, best fit, poor fit,
 *     alternatives — are absent rather than generated. §12.4 step 4 requires
 *     each to be a separately reviewable editorial judgment, and no such
 *     record exists yet. Writing them from claims would be the machine taking
 *     an editorial position no human has taken.
 *
 * The module is pure and database-free so its rules can be tested exhaustively
 * without Postgres.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { claimStaleness, type PublishableClaim, type Staleness } from '../evidence/publication'

/** Bumped when the document shape changes incompatibly. Stored on every revision. */
export const PROFILE_SCHEMA_VERSION = 'profile-document/1'

/** Identifies the code that built a document, so a bad generation is traceable. */
export const PROFILE_GENERATOR_VERSION = 'profile-generator/1'

/**
 * SPEC §6.1: "Unknown means 'Not publicly confirmed.' Absence of documentation
 * is not evidence that a feature does not exist."
 */
export const NOT_PUBLICLY_CONFIRMED = 'Not publicly confirmed.'

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

/**
 * The factual sections of SPEC §6.1, in the order a profile presents them.
 *
 * Every section is always emitted, including the ones no claim populates. A
 * missing section would let a reader assume the question was never asked; an
 * empty one that says "Not publicly confirmed." tells them it was asked and
 * not answered by a citable source.
 */
export const PROFILE_SECTIONS = [
  { key: 'identity', title: 'Product and company' },
  { key: 'availability', title: 'Availability and limitations' },
  { key: 'capabilities', title: 'Capabilities and supported use cases' },
  { key: 'autonomy', title: 'Autonomy, approvals, and failure controls' },
  { key: 'memory', title: 'Memory and personalisation' },
  { key: 'integrations', title: 'Integrations, channels, and devices' },
  { key: 'deployment', title: 'Deployment and technical requirements' },
  { key: 'privacy', title: 'Privacy, data handling, and security' },
  { key: 'pricing', title: 'Pricing, plans, and material limits' },
  { key: 'setup', title: 'Setup difficulty and estimated effort' },
  { key: 'other', title: 'Other verified facts' },
] as const

export type ProfileSectionKey = (typeof PROFILE_SECTIONS)[number]['key']

const SECTION_KEYS = PROFILE_SECTIONS.map((s) => s.key) as [
  ProfileSectionKey,
  ...ProfileSectionKey[],
]

/**
 * Attribute-to-section rules, applied in order; the first match wins.
 *
 * Claim attributes are machine keys (`^[a-z0-9_.]+$`, see
 * ../model-runtime/schemas.ts) chosen per research brief, so this cannot be a
 * closed list without silently dropping facts a future brief introduces.
 * Anything unmatched falls to 'other' — a verified fact is never discarded for
 * being unanticipated.
 */
const SECTION_RULES: readonly (readonly [RegExp, ProfileSectionKey])[] = [
  [/^(pricing|price|plan|billing|free|trial|cost)|_(price|cost)_?|price_usd$/, 'pricing'],
  [/^(privacy|security|data|retention|encryption|compliance)|local_data_storage/, 'privacy'],
  [/^(integration|channel|device|ecosystem|tool_|api_|connector)/, 'integrations'],
  [/^(memory|personalisation|personalization|context|profile_)/, 'memory'],
  [/^(autonomy|approval|permission|guardrail|failure|rollback|human_in)/, 'autonomy'],
  [/^(deployment|self_hosted|hosting|platform_support|requirement|os_|runtime)/, 'deployment'],
  [/^(setup|onboarding|effort|difficulty|support_)/, 'setup'],
  [/^(availability|region|country|geograph|language|waitlist|launch)/, 'availability'],
  [/^(capability|capabilities|use_case|feature|task_|action_|skill)/, 'capabilities'],
  [/^(vendor|company|product|founded|headquarters|ownership|funding)/, 'identity'],
]

export function sectionForAttribute(attribute: string): ProfileSectionKey {
  for (const [pattern, key] of SECTION_RULES) {
    if (pattern.test(attribute)) return key
  }
  return 'other'
}

// ---------------------------------------------------------------------------
// Document schema
// ---------------------------------------------------------------------------

/**
 * A document read back out of the database is untrusted input in exactly the
 * way a form post is: it has been through storage, and the code that wrote it
 * may be older than the code reading it. Every public render parses it through
 * this schema first, so a fact that has lost its provenance fails closed
 * instead of rendering as an unsourced statement.
 */
const isoDate = z.iso.datetime()

const httpUrl = z.string().refine(
  (value) => {
    try {
      const { protocol } = new URL(value)
      return protocol === 'http:' || protocol === 'https:'
    } catch {
      return false
    }
  },
  { message: 'A source URL must be an absolute http or https URL.' },
)

const profileFactSchema = z
  .object({
    claimId: z.uuid(),
    attribute: z.string().min(1),
    label: z.string().min(1),
    statement: z.string().min(1),
    value: z.string().min(1).nullable(),
    sourceUrl: httpUrl,
    sourceTitle: z.string().nullable(),
    sourcePublisher: z.string().nullable(),
    verifiedAt: isoDate,
    expiresAt: isoDate,
  })
  .strict()
export type ProfileFact = z.infer<typeof profileFactSchema>

const profileSectionSchema = z
  .object({
    key: z.enum(SECTION_KEYS),
    title: z.string().min(1),
    facts: z.array(profileFactSchema),
    unknownText: z.literal(NOT_PUBLICLY_CONFIRMED),
  })
  .strict()
export type ProfileSection = z.infer<typeof profileSectionSchema>

const profileSourceSchema = z
  .object({
    url: httpUrl,
    title: z.string().nullable(),
    publisher: z.string().nullable(),
    capturedAt: isoDate,
    contentSha256: z.string().regex(/^[0-9a-f]{64}$/),
    claimCount: z.number().int().positive(),
  })
  .strict()
export type ProfileSource = z.infer<typeof profileSourceSchema>

export const profileDocumentSchema = z
  .object({
    schemaVersion: z.literal(PROFILE_SCHEMA_VERSION),
    generatorVersion: z.string().min(1),
    builtAt: isoDate,
    platform: z
      .object({
        id: z.uuid(),
        slug: z.string().min(1),
        name: z.string().min(1),
        vendor: z.string().nullable(),
        homepageUrl: httpUrl.nullable(),
      })
      .strict(),
    sections: z.array(profileSectionSchema),
    sources: z.array(profileSourceSchema),
    claimIds: z.array(z.uuid()),
    evidence: z
      .object({
        claimCount: z.number().int().nonnegative(),
        sourceCount: z.number().int().nonnegative(),
        oldestVerifiedAt: isoDate.nullable(),
        newestVerifiedAt: isoDate.nullable(),
        earliestExpiresAt: isoDate.nullable(),
      })
      .strict(),
    /**
     * What the publication gate held back. Published as a count rather than
     * omitted: a reader who is told two facts are withheld pending a source
     * disagreement knows more than one shown a page that quietly says less.
     */
    withheld: z
      .object({
        conflicted: z.number().int().nonnegative(),
        expired: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict()

export type ProfileDocument = z.infer<typeof profileDocumentSchema>

export type ParsedProfileDocument =
  | { ok: true; value: ProfileDocument }
  | { ok: false; issues: z.core.$ZodIssue[] }

export function parseProfileDocument(input: unknown): ParsedProfileDocument {
  const result = profileDocumentSchema.safeParse(input)
  return result.success
    ? { ok: true, value: result.data }
    : { ok: false, issues: result.error.issues }
}

// ---------------------------------------------------------------------------
// Building
// ---------------------------------------------------------------------------

/** `monthly_price_usd` → `Monthly price usd`. A key is not a label. */
function labelFor(attribute: string): string {
  const words = attribute.replace(/[._]+/g, ' ').trim()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/**
 * The displayable form of a claim's machine-comparable value, or null when the
 * claim carries only a statement.
 *
 * A number is always shown with its unit: "20" and "20 USD/month" are not the
 * same fact, and dropping the unit would turn a precise claim into a vague one.
 */
export function formatClaimValue(claim: {
  valueText: string | null
  valueNumber: string | null
  valueBoolean: boolean | null
  unit: string | null
}): string | null {
  if (claim.valueBoolean !== null) return claim.valueBoolean ? 'Yes' : 'No'
  if (claim.valueNumber !== null) {
    return claim.unit ? `${claim.valueNumber} ${claim.unit}` : claim.valueNumber
  }
  if (claim.valueText !== null && claim.valueText.trim() !== '') {
    return claim.unit ? `${claim.valueText} ${claim.unit}` : claim.valueText
  }
  return null
}

export type BuildProfileInput = {
  platform: {
    id: string
    slug: string
    name: string
    vendor: string | null
    homepageUrl: string | null
  }
  claims: readonly PublishableClaim[]
  /** Counts from the publication gate, for disclosure. */
  withheld: { conflicted: number; expired: number }
  now?: Date
  generatorVersion?: string
}

/**
 * Builds the document for one platform from its publishable claims.
 *
 * Output is deterministic: claims are sorted by id, sections keep their
 * declared order, and sources are ordered by first appearance. The same claim
 * set therefore always produces byte-identical JSON, which is what makes a
 * revision hash meaningful and a before/after diff readable.
 */
export function buildProfileDocument(input: BuildProfileInput): ProfileDocument {
  const now = input.now ?? new Date()
  const claims = [...input.claims].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  const factsBySection = new Map<ProfileSectionKey, ProfileFact[]>()
  for (const key of SECTION_KEYS) factsBySection.set(key, [])

  const sources = new Map<string, ProfileSource>()

  for (const claim of claims) {
    const section = sectionForAttribute(claim.attribute)
    factsBySection.get(section)?.push({
      claimId: claim.id,
      attribute: claim.attribute,
      label: labelFor(claim.attribute),
      statement: claim.statement,
      value: formatClaimValue(claim),
      sourceUrl: claim.sourceUrl,
      sourceTitle: claim.sourceTitle,
      sourcePublisher: claim.sourcePublisher,
      verifiedAt: claim.verifiedAt.toISOString(),
      expiresAt: claim.expiresAt.toISOString(),
    })

    const existing = sources.get(claim.sourceUrl)
    if (existing) {
      existing.claimCount += 1
    } else {
      sources.set(claim.sourceUrl, {
        url: claim.sourceUrl,
        title: claim.sourceTitle,
        publisher: claim.sourcePublisher,
        capturedAt: claim.sourceCapturedAt.toISOString(),
        contentSha256: claim.sourceContentSha256,
        claimCount: 1,
      })
    }
  }

  const verifiedTimes = claims.map((c) => c.verifiedAt.getTime())
  const expiryTimes = claims.map((c) => c.expiresAt.getTime())

  return {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    generatorVersion: input.generatorVersion ?? PROFILE_GENERATOR_VERSION,
    builtAt: now.toISOString(),
    platform: input.platform,
    sections: PROFILE_SECTIONS.map((section) => ({
      key: section.key,
      title: section.title,
      facts: factsBySection.get(section.key) ?? [],
      unknownText: NOT_PUBLICLY_CONFIRMED as typeof NOT_PUBLICLY_CONFIRMED,
    })),
    sources: [...sources.values()],
    claimIds: claims.map((c) => c.id),
    evidence: {
      claimCount: claims.length,
      sourceCount: sources.size,
      oldestVerifiedAt:
        verifiedTimes.length > 0 ? new Date(Math.min(...verifiedTimes)).toISOString() : null,
      newestVerifiedAt:
        verifiedTimes.length > 0 ? new Date(Math.max(...verifiedTimes)).toISOString() : null,
      earliestExpiresAt:
        expiryTimes.length > 0 ? new Date(Math.min(...expiryTimes)).toISOString() : null,
    },
    withheld: { ...input.withheld },
  }
}

// ---------------------------------------------------------------------------
// Request-time safety layer
// ---------------------------------------------------------------------------

export type RenderedFact = ProfileFact & { staleness: Exclude<Staleness, 'expired'> }

export type RenderedSection = {
  key: ProfileSectionKey
  title: string
  facts: RenderedFact[]
  /** Facts in the revision that this request is withholding as expired. */
  withheldCount: number
  unknownText: string
}

export type RenderedProfile = {
  document: ProfileDocument
  sections: RenderedSection[]
  factCount: number
  warnings: {
    expiredFacts: number
    expiringFacts: number
    conflictedClaims: number
  }
  /** True when every fact in the revision is still current and nothing was withheld. */
  isFullyCurrent: boolean
}

/**
 * Applies the request-time safety layer of SPEC §10.5 to an immutable revision.
 *
 * A revision is frozen at publication, so a claim inside it can expire while it
 * is still the active version. The spec's answer is not to rebuild the page on
 * demand — the worker may be unable to — but to withhold the expired fact at
 * request time and say that a verification update is in progress. Expiry is
 * therefore enforced here even when nothing else is working, and a stale price
 * can never survive on the page by virtue of having once been approved.
 */
export function renderProfile(
  document: ProfileDocument,
  now: Date = new Date(),
): RenderedProfile {
  let expiredFacts = 0
  let expiringFacts = 0
  let factCount = 0

  const sections: RenderedSection[] = document.sections.map((section) => {
    const facts: RenderedFact[] = []
    let withheldCount = 0

    for (const fact of section.facts) {
      const staleness = claimStaleness({ expiresAt: new Date(fact.expiresAt) }, now)
      if (staleness === 'expired') {
        withheldCount += 1
        expiredFacts += 1
        continue
      }
      if (staleness === 'expiring') expiringFacts += 1
      facts.push({ ...fact, staleness })
      factCount += 1
    }

    return {
      key: section.key,
      title: section.title,
      facts,
      withheldCount,
      unknownText: section.unknownText,
    }
  })

  return {
    document,
    sections,
    factCount,
    warnings: {
      expiredFacts,
      expiringFacts,
      conflictedClaims: document.withheld.conflicted,
    },
    isFullyCurrent:
      expiredFacts === 0 && document.withheld.conflicted === 0 && document.withheld.expired === 0,
  }
}

// ---------------------------------------------------------------------------
// Claim-set identity
// ---------------------------------------------------------------------------

/**
 * The digest of the exact claim set a revision was built from (SPEC §11.6:
 * "complete set and hash of supporting claim IDs").
 *
 * Order-independent, because the set is what matters — the same evidence
 * arriving in a different row order is the same publication, and the hash has
 * to be able to say so. Publication re-computes this against the live gate and
 * refuses to activate a revision whose evidence has moved underneath it.
 */
export function claimSetSha256(claimIds: readonly string[]): string {
  const canonical = [...claimIds].sort().join('\n')
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}
