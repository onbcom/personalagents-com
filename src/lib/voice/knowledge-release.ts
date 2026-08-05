/**
 * The VoiceGenie knowledge release: what "Persia" is allowed to know and say.
 *
 * SPEC.md rev 2.3 §14.3/§14.4/§14.5/§14.8 and the operator's directive draw the
 * same line here that ../profile/document.ts draws for a public web page: a
 * release is not a rendering of research, and it is not a rendering of a
 * platform profile either — it is a controlled synthesis of *already-approved*
 * claims (`PublishableClaim`, the output of `publishableClaims()` in
 * ../evidence/publication.ts) plus the active recommendation rubric, and
 * nothing else. There is no parameter through which an unreviewed sentence, a
 * reviewer's excerpt, a caller's transcript, or a private research report could
 * arrive, so a release built by this module cannot leak one.
 *
 * ONE release, not one per platform. VoiceGenie's knowledge base is loaded once
 * for the "Persia" assistant that fields every consultation call; a per-platform
 * release would either require the call flow to already know which platform the
 * caller cares about (it does not — that is what the call is for) or would
 * multiply the surfaces an operator has to review before every load. So this
 * module builds a single, site-wide document from every currently publishable
 * claim across every platform, identified only by the minimal (id, slug, name)
 * a spoken sentence needs to say whose fact it is.
 *
 * Two fields that exist on `PublishableClaim` are deliberately absent from
 * `VoiceKnowledgeFact`, and the schema below is `.strict()` so neither can be
 * smuggled back in by a future edit:
 *
 *   - `sourceExcerpt` is a reviewer's working material, not something an
 *     assistant should ever read aloud to a stranger on the phone.
 *   - `sourceStorageKey` names a private R2 object. A caller has no business
 *     receiving it, and a field that does not exist cannot be spoken by
 *     accident.
 *
 * The policy rules below are fixed English constants — no model, no
 * randomness, no per-call variation — because a policy that could drift per
 * generation would not be reviewable as a single approved document, and
 * because whether the assistant discloses its identity, separates two kinds of
 * consent, or claims persistence it cannot back up is not the kind of decision
 * this project lets an LLM improvise. Each is named and independently
 * assertable so a future edit that weakens one is a visible, single-line diff.
 *
 * Digests exist for the same reason they exist in ../profile/document.ts and
 * ../profile/revisions.ts: a human approves what they saw, and the system has
 * to be able to prove, before it lets that approval take effect, that what
 * would be exported is byte-for-byte the same evidence.
 *
 *   - `contentSha256` deliberately excludes `builtAt`. A wall-clock timestamp
 *     is not content; hashing it in would mean regenerating from unchanged
 *     evidence produces a "new" release every time, which would make the
 *     unique-content index in migrations/0010_voice_knowledge.sql useless and
 *     would make "did anything actually change" unanswerable by comparing
 *     hashes.
 *   - `sourceSetSha256` is computed over the *claim set the release was built
 *     from* (not the facts that survived the defense-in-depth expiry filter
 *     below) — see `voiceKnowledgeSourceSetSha256`. It is the provenance
 *     digest approval re-derives against the live publication gate to detect
 *     drift: a claim withdrawn, re-verified, or expired between generation and
 *     approval changes this digest even if, by coincidence, the rendered fact
 *     list did not.
 *   - `rubricSha256` is over the rubric definition, so an edit to the rubric
 *     — which changes what Persia asks a caller — is visible as drift exactly
 *     like an evidence change is.
 *
 * This module is pure and database-free so every one of these properties is
 * provable by a fast unit test suite without Postgres; see
 * tests/unit/voice-knowledge.test.ts.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { PublishableClaim } from '../evidence/publication'
import { IMPORTANCE_LEVELS, type RubricDefinition } from '../recommendation/rubric'

/** Bumped when the release shape changes incompatibly. Stored on every row. */
export const VOICE_KNOWLEDGE_SCHEMA_VERSION = 'voice-knowledge-release/1'

/** Identifies the code that built a release, so a bad generation is traceable. */
export const VOICE_KNOWLEDGE_GENERATOR_VERSION = 'voice-knowledge-generator/1'

/**
 * The assistant's identity, disclosed verbatim at the start of every call. A
 * test pins this exact string: it is not a label a template composes from
 * parts, it is a sentence a caller hears.
 */
export const PERSIA_IDENTITY = 'Persia, the AI voice guide for PersonalAgents.com.'

// ---------------------------------------------------------------------------
// Policy — fixed English rules, no model, no randomness
// ---------------------------------------------------------------------------

export type VoiceKnowledgePolicyRule = {
  key: string
  text: string
}

/**
 * Every rule Persia operates under, each independently named and testable. See
 * the module comment for why these are fixed constants rather than generated
 * text.
 */
export const VOICE_KNOWLEDGE_POLICY_RULES: readonly VoiceKnowledgePolicyRule[] = [
  {
    key: 'identity_disclosure',
    text: `States plainly that it is ${PERSIA_IDENTITY} at the start of every call, before anything else is discussed.`,
  },
  {
    key: 'recording_consent',
    text:
      "Obtains the caller's consent to being recorded and transcribed, where legally applicable, " +
      'before any recording or transcript is stored.',
  },
  {
    key: 'consent_separation',
    text:
      'Treats consent to a consultation summary and consent to marketing as two separate decisions, ' +
      'each asked for on its own. Declining marketing never withholds the consultation summary or ' +
      'any other part of the service.',
  },
  {
    key: 'no_improvisation',
    text:
      'States plainly when information is missing, stale, conflicting, or unverified, and does not ' +
      'improvise or guess an answer it cannot support.',
  },
  {
    key: 'no_unconfirmed_persistence_claims',
    text:
      'Never tells a caller that something has been stored, saved, or remembered unless that has ' +
      'actually been confirmed.',
  },
  {
    key: 'no_guarantees',
    text: 'Never guarantees an outcome, privacy, security, reliability, or suitability for the caller.',
  },
  {
    key: 'human_fallback',
    text: 'Offers an appropriate human fallback when it cannot help, or whenever the caller asks for one.',
  },
  {
    key: 'deterministic_recommendation',
    text:
      "Uses PersonalAgents.com's deterministic post-call recommendation service to produce a ranking, " +
      'rather than inventing or improvising one itself.',
  },
] as const

// ---------------------------------------------------------------------------
// Facts and questions
// ---------------------------------------------------------------------------

/** The minimal platform identity a spoken sentence needs to attribute a fact. */
export type VoiceKnowledgePlatformIdentity = {
  id: string
  slug: string
  name: string
}

/**
 * One fact Persia may state. Deliberately narrower than `PublishableClaim` —
 * see the module comment for the two fields left out on purpose.
 */
export type VoiceKnowledgeFact = {
  claimId: string
  attribute: string
  statement: string
  platform: VoiceKnowledgePlatformIdentity
  sourceUrl: string
  verifiedAt: string
  expiresAt: string
}

/**
 * One qualification question, sourced from the active rubric's criteria and
 * never duplicated or re-worded here. `importanceLevels` is the fixed answer
 * vocabulary from ../recommendation/rubric.ts — repeated onto every question
 * rather than left implicit, so a stored release is fully self-describing and
 * does not depend on the reader also knowing the rubric module's constants.
 */
export type VoiceKnowledgeQuestion = {
  key: string
  label: string
  importanceLevels: readonly (typeof IMPORTANCE_LEVELS)[number][]
}

export type VoiceKnowledgeRelease = {
  schemaVersion: typeof VOICE_KNOWLEDGE_SCHEMA_VERSION
  generatorVersion: string
  builtAt: string
  identity: typeof PERSIA_IDENTITY
  policy: VoiceKnowledgePolicyRule[]
  facts: VoiceKnowledgeFact[]
  questions: VoiceKnowledgeQuestion[]
  rubricVersion: string
  /** What the defense-in-depth expiry filter below withheld beyond the gate. */
  withheld: { expired: number }
}

// ---------------------------------------------------------------------------
// Schema — a stored release is untrusted input the moment it is read back
// ---------------------------------------------------------------------------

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

const platformIdentitySchema = z
  .object({ id: z.uuid(), slug: z.string().min(1), name: z.string().min(1) })
  .strict()

const policyRuleSchema = z.object({ key: z.string().min(1), text: z.string().min(1) }).strict()

/**
 * `.strict()` is the enforcement, not the fact list above: a document carrying
 * `sourceExcerpt` or `sourceStorageKey` — or any other field the builder never
 * produces — fails to parse rather than being silently accepted and rendered.
 */
const factSchema = z
  .object({
    claimId: z.uuid(),
    attribute: z.string().min(1),
    statement: z.string().min(1),
    platform: platformIdentitySchema,
    sourceUrl: httpUrl,
    verifiedAt: isoDate,
    expiresAt: isoDate,
  })
  .strict()

const questionSchema = z
  .object({
    key: z.string().min(1),
    label: z.string().min(1),
    importanceLevels: z.array(z.enum(IMPORTANCE_LEVELS)).min(1),
  })
  .strict()

export const voiceKnowledgeReleaseSchema = z
  .object({
    schemaVersion: z.literal(VOICE_KNOWLEDGE_SCHEMA_VERSION),
    generatorVersion: z.string().min(1),
    builtAt: isoDate,
    identity: z.literal(PERSIA_IDENTITY),
    policy: z.array(policyRuleSchema).min(1),
    facts: z.array(factSchema),
    questions: z.array(questionSchema),
    rubricVersion: z.string().min(1),
    withheld: z.object({ expired: z.number().int().nonnegative() }).strict(),
  })
  .strict()

export type ParsedVoiceKnowledgeRelease =
  | { ok: true; value: VoiceKnowledgeRelease }
  | { ok: false; issues: z.core.$ZodIssue[] }

/**
 * A release read back out of the database is untrusted input in exactly the
 * way a form post is. A release that no longer satisfies this schema is never
 * exported partially: the caller gets `ok: false` and has to fail closed, the
 * same rule `parseProfileDocument` enforces for a public page.
 */
export function parseVoiceKnowledgeRelease(input: unknown): ParsedVoiceKnowledgeRelease {
  const result = voiceKnowledgeReleaseSchema.safeParse(input)
  return result.success
    ? { ok: true, value: result.data as VoiceKnowledgeRelease }
    : { ok: false, issues: result.error.issues }
}

// ---------------------------------------------------------------------------
// Building
// ---------------------------------------------------------------------------

export type BuildVoiceKnowledgeReleaseInput = {
  /** Already the output of `publishableClaims()` — see the module comment. */
  claims: readonly PublishableClaim[]
  /** Minimal identity for every platform any claim above may cite. */
  platforms: readonly VoiceKnowledgePlatformIdentity[]
  rubric: { version: string; definition: RubricDefinition }
  now?: Date
  generatorVersion?: string
}

/**
 * Builds the single, site-wide knowledge release.
 *
 * Two defensive choices, both deliberate:
 *
 *   1. A claim whose `expiresAt` has passed `now` is excluded even though
 *      `publishableClaims()` already applied that filter at read time. The
 *      exclusion is counted in `withheld.expired` and disclosed on the release
 *      rather than silently dropped, mirroring how `buildProfileDocument`
 *      discloses what the gate withheld.
 *   2. A claim whose platform is not present in `platforms` is dropped rather
 *      than rendered with a guessed identity. This should not happen in
 *      practice — the caller is expected to pass every platform any claim in
 *      `claims` references — but a release is not the place to fail loudly
 *      over a caller's bookkeeping mistake when failing quietly (one fact
 *      short, provably so via the fact count) is available.
 *
 * Output is deterministic: facts are sorted by claim id, questions keep the
 * rubric's own order (never re-sorted — "questions by rubric order" is a
 * promise about the source of truth, not about presentation), and the object
 * field order in every literal below is fixed, so `JSON.stringify` of the same
 * input always produces the same bytes.
 */
export function buildVoiceKnowledgeRelease(
  input: BuildVoiceKnowledgeReleaseInput,
): VoiceKnowledgeRelease {
  const now = input.now ?? new Date()
  const platformById = new Map(input.platforms.map((p) => [p.id, p]))

  let expiredWithheld = 0
  const facts: VoiceKnowledgeFact[] = []

  for (const claim of input.claims) {
    if (claim.expiresAt.getTime() <= now.getTime()) {
      expiredWithheld += 1
      continue
    }
    const platform = platformById.get(claim.platformId)
    if (!platform) continue

    facts.push({
      claimId: claim.id,
      attribute: claim.attribute,
      statement: claim.statement,
      platform,
      sourceUrl: claim.sourceUrl,
      verifiedAt: claim.verifiedAt.toISOString(),
      expiresAt: claim.expiresAt.toISOString(),
    })
  }

  facts.sort((a, b) => (a.claimId < b.claimId ? -1 : a.claimId > b.claimId ? 1 : 0))

  const questions: VoiceKnowledgeQuestion[] = input.rubric.definition.criteria.map((criterion) => ({
    key: criterion.key,
    label: criterion.label,
    importanceLevels: IMPORTANCE_LEVELS,
  }))

  return {
    schemaVersion: VOICE_KNOWLEDGE_SCHEMA_VERSION,
    generatorVersion: input.generatorVersion ?? VOICE_KNOWLEDGE_GENERATOR_VERSION,
    builtAt: now.toISOString(),
    identity: PERSIA_IDENTITY,
    policy: VOICE_KNOWLEDGE_POLICY_RULES as VoiceKnowledgePolicyRule[],
    facts,
    questions,
    rubricVersion: input.rubric.version,
    withheld: { expired: expiredWithheld },
  }
}

// ---------------------------------------------------------------------------
// Digests
// ---------------------------------------------------------------------------

/**
 * The digest approval binds and export names. Excludes `builtAt` — see the
 * module comment — so regenerating from unchanged evidence is provably a
 * no-op rather than a new draft every time.
 */
export function voiceKnowledgeContentSha256(release: VoiceKnowledgeRelease): string {
  const { builtAt: _builtAt, ...contentOnly } = release
  return createHash('sha256').update(JSON.stringify(contentOnly), 'utf8').digest('hex')
}

/**
 * Provenance over the exact claim set a release was (or would be) built from —
 * not over the facts that survived the defense-in-depth expiry filter, and
 * deliberately so: this is what approval re-derives against the live
 * publication gate to catch a claim withdrawn, re-verified, or newly expired
 * between generation and approval, independent of whether that claim happened
 * to still be inside the rendered fact list.
 */
export function voiceKnowledgeSourceSetSha256(claims: readonly PublishableClaim[]): string {
  const lines = claims
    .map(
      (claim) =>
        `${claim.id}:${claim.sourceContentSha256}:${claim.verifiedAt.toISOString()}:${claim.expiresAt.toISOString()}`,
    )
    .sort()
  return createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex')
}

/** Makes a rubric edit visible as drift, exactly like an evidence change is. */
export function voiceKnowledgeRubricSha256(definition: RubricDefinition): string {
  return createHash('sha256').update(JSON.stringify(definition), 'utf8').digest('hex')
}

// ---------------------------------------------------------------------------
// Diff — for the admin preview
// ---------------------------------------------------------------------------

export type VoiceKnowledgeReleaseDiff = {
  factsAdded: VoiceKnowledgeFact[]
  factsRemoved: VoiceKnowledgeFact[]
  factsChanged: { previous: VoiceKnowledgeFact; next: VoiceKnowledgeFact }[]
  questionsChanged: boolean
  policyChanged: boolean
}

/**
 * A pure before/after comparison for the admin diff view. `previous === null`
 * means there is no currently-approved release to compare against — every
 * fact in `next` is then reported as added, which is the correct reading of
 * "this is the first release" rather than a special case the caller has to
 * branch on.
 */
export function diffVoiceKnowledgeReleases(
  previous: VoiceKnowledgeRelease | null,
  next: VoiceKnowledgeRelease,
): VoiceKnowledgeReleaseDiff {
  const previousByClaim = new Map((previous?.facts ?? []).map((fact) => [fact.claimId, fact]))
  const nextByClaim = new Map(next.facts.map((fact) => [fact.claimId, fact]))

  const factsAdded: VoiceKnowledgeFact[] = []
  const factsChanged: { previous: VoiceKnowledgeFact; next: VoiceKnowledgeFact }[] = []

  for (const [claimId, fact] of nextByClaim) {
    const before = previousByClaim.get(claimId)
    if (!before) {
      factsAdded.push(fact)
    } else if (JSON.stringify(before) !== JSON.stringify(fact)) {
      factsChanged.push({ previous: before, next: fact })
    }
  }

  const factsRemoved: VoiceKnowledgeFact[] = []
  for (const [claimId, fact] of previousByClaim) {
    if (!nextByClaim.has(claimId)) factsRemoved.push(fact)
  }

  return {
    factsAdded,
    factsRemoved,
    factsChanged,
    questionsChanged: JSON.stringify(previous?.questions ?? []) !== JSON.stringify(next.questions),
    policyChanged: JSON.stringify(previous?.policy ?? []) !== JSON.stringify(next.policy),
  }
}
