/**
 * Deterministic scoring.
 *
 * This module is the enforcement, in code, of two promises made on
 * /methodology/: "recommendations cannot be bought" and every option's
 * reasoning is shown. Both come down to what this file is and is not allowed
 * to see and do:
 *
 *   - `ScoreableClaim` is the only shape `computeRecommendation` accepts.
 *     It carries platform identity, claim/evidence identity (so a result can
 *     be cited), and the machine-comparable value — and nothing else. There is
 *     no field here for a commercial relationship, a referral, a sponsorship,
 *     or a pricing arrangement between PersonalAgents.com and a platform,
 *     because no such field is ever selected by the loader in index.ts. A
 *     scoring bug could misuse a field that exists on this type; it cannot
 *     misuse a field that was never loaded onto it in the first place.
 *   - Every function below is pure: no randomness, no wall-clock read, no I/O.
 *     Given the same claims, rubric, and answers, `computeRecommendation`
 *     returns byte-identical output every time, regardless of the order the
 *     claims arrive in (tests/unit/recommendation.test.ts asserts both
 *     properties directly).
 */
import {
  IMPORTANCE_MULTIPLIER,
  type AnswerMap,
  type RubricCriterion,
  type RubricDefinition,
} from './rubric'

// ---------------------------------------------------------------------------
// The narrow, structurally uninfluenceable scoring input
// ---------------------------------------------------------------------------

export type ScoreableClaim = {
  // Platform identity — required to attribute a score to a platform and to
  // provide the tie-break key (slug, ascending) documented below.
  readonly platformId: string
  readonly platformSlug: string
  readonly platformName: string
  // Evidence identity — required so a returned option can cite exactly the
  // claim that produced its score. This is provenance a reader can check for
  // themselves, not a commercial field.
  readonly claimId: string
  readonly statement: string
  readonly sourceUrl: string
  // The machine-comparable fact.
  readonly attribute: string
  readonly valueText: string | null
  readonly valueNumber: number | null
  readonly valueBoolean: boolean | null
  readonly unit: string | null
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

export type CriterionExplanation =
  | {
      key: string
      label: string
      matched: true
      claimId: string
      statement: string
      sourceUrl: string
      /** 0..1 contribution before the visitor's weighting was applied. */
      rawScore: number
    }
  | {
      key: string
      label: string
      matched: false
      /** Human-readable reason there is nothing to cite for this criterion on this platform. */
      reason: string
    }

export type RecommendationOption = {
  platformId: string
  platformSlug: string
  platformName: string
  /** Weighted average of matched criteria, 0..1. */
  score: number
  /** One entry per criterion the visitor did not skip, in rubric order. */
  criteria: CriterionExplanation[]
}

export type RecommendationResult = {
  /** 0..3 options, ranked highest score first. Never a padded or guessed list. */
  options: RecommendationOption[]
}

// ---------------------------------------------------------------------------
// Scoring a single criterion against a single claim
// ---------------------------------------------------------------------------

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/**
 * Returns `null` when the claim exists but does not carry the value field the
 * criterion's mode needs (e.g. a `text_enum` criterion against a claim with no
 * `valueText`). That is treated identically to no claim existing at all: both
 * mean there is nothing usable to cite, so the criterion is excluded rather
 * than scored as a failure.
 */
function rawCriterionScore(criterion: RubricCriterion, claim: ScoreableClaim): number | null {
  switch (criterion.mode) {
    case 'boolean_match':
      if (claim.valueBoolean === null) return null
      return claim.valueBoolean === criterion.target ? 1 : 0

    // A non-finite number is treated as no usable value rather than clamped:
    // NaN survives clamp(), propagates through the weighted sum, and makes the
    // whole platform's score incomparable. Excluding the criterion is the same
    // thing we do for a claim that carries no number at all, which is what an
    // unparseable NUMERIC effectively is.
    case 'numeric_lower_better': {
      if (claim.valueNumber === null || !Number.isFinite(claim.valueNumber)) return null
      const value = clamp(claim.valueNumber, criterion.min, criterion.max)
      return (criterion.max - value) / (criterion.max - criterion.min)
    }

    case 'numeric_higher_better': {
      if (claim.valueNumber === null || !Number.isFinite(claim.valueNumber)) return null
      const value = clamp(claim.valueNumber, criterion.min, criterion.max)
      return (value - criterion.min) / (criterion.max - criterion.min)
    }

    case 'text_enum': {
      if (claim.valueText === null) return null
      const normalized = claim.valueText.trim().toLowerCase()
      // A value present but not in the rubric's map is evidence that exists
      // and simply does not earn credit — not evidence that is missing, so
      // this is a matched criterion with a raw score of 0, not an exclusion.
      //
      // `Object.hasOwn` rather than a plain lookup: `scores` is parsed from
      // JSONB, so a claim whose text normalises to `constructor`, `toString`,
      // or similar would otherwise read a function off Object.prototype,
      // survive the `?? 0`, and turn this platform's score into NaN — which
      // then sorts arbitrarily against real scores.
      if (!Object.hasOwn(criterion.scores, normalized)) return 0
      const score = criterion.scores[normalized]
      return typeof score === 'number' && Number.isFinite(score) ? score : 0
    }
  }
}

// ---------------------------------------------------------------------------
// Scoring all platforms
// ---------------------------------------------------------------------------

/**
 * Deterministically scores every platform present in `claims` against the
 * criteria the visitor did not skip, and returns the top 3 by score.
 *
 * Determinism against input order relies on two things: (1) each platform's
 * weighted sum is accumulated by iterating the rubric's fixed criterion
 * order, never the input `claims` order, so claim array order cannot change a
 * platform's own score; and (2) the final ranking always sorts explicitly by
 * score descending, then by platform slug ascending, so two platforms that
 * happen to tie are ordered the same way regardless of which one appeared
 * first in `claims`. Slug is the documented, stable tie-break key because it
 * is unique, human-legible, and never changes for a platform.
 */
export function computeRecommendation(
  claims: readonly ScoreableClaim[],
  rubric: RubricDefinition,
  answers: AnswerMap,
): RecommendationResult {
  const activeCriteria = rubric.criteria.filter((c) => {
    const level = answers[c.key]
    return level !== undefined && level !== 'skip'
  })
  if (activeCriteria.length === 0) return { options: [] }

  // Group claims by platform, then by attribute. When more than one claim on
  // the same platform shares an attribute (the publication gate should
  // prevent this via conflict detection, but this function must not assume
  // its caller got that right), the claim with the lexicographically smallest
  // id is used — a fixed, arbitrary-but-stable rule that does not depend on
  // which claim happened to appear first in `claims`.
  type PlatformGroup = { slug: string; name: string; byAttribute: Map<string, ScoreableClaim> }
  const platforms = new Map<string, PlatformGroup>()
  for (const claim of claims) {
    let group = platforms.get(claim.platformId)
    if (!group) {
      group = { slug: claim.platformSlug, name: claim.platformName, byAttribute: new Map() }
      platforms.set(claim.platformId, group)
    }
    const existing = group.byAttribute.get(claim.attribute)
    if (!existing || claim.claimId < existing.claimId) {
      group.byAttribute.set(claim.attribute, claim)
    }
  }

  const options: RecommendationOption[] = []

  for (const [platformId, group] of platforms) {
    let weightedSum = 0
    let weightUsed = 0
    const criteriaOut: CriterionExplanation[] = []

    for (const criterion of activeCriteria) {
      const multiplier = IMPORTANCE_MULTIPLIER[answers[criterion.key]!]
      const claim = group.byAttribute.get(criterion.attribute)
      const raw = claim ? rawCriterionScore(criterion, claim) : null

      if (raw === null) {
        criteriaOut.push({
          key: criterion.key,
          label: criterion.label,
          matched: false,
          reason: `We have no verified answer for "${criterion.label}" yet.`,
        })
        continue
      }

      const weight = criterion.weight * multiplier
      weightedSum += raw * weight
      weightUsed += weight
      criteriaOut.push({
        key: criterion.key,
        label: criterion.label,
        matched: true,
        // claim is non-null whenever raw is non-null.
        claimId: claim!.claimId,
        statement: claim!.statement,
        sourceUrl: claim!.sourceUrl,
        rawScore: raw,
      })
    }

    // No matched criterion means no citable basis for a score at all — the
    // methodology promise is that every option carries the evidence behind
    // it, so a platform with nothing to cite is omitted, not shown at 0%.
    if (weightUsed === 0) continue

    options.push({
      platformId,
      platformSlug: group.slug,
      platformName: group.name,
      score: weightedSum / weightUsed,
      criteria: criteriaOut,
    })
  }

  options.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return a.platformSlug < b.platformSlug ? -1 : a.platformSlug > b.platformSlug ? 1 : 0
  })

  return { options: options.slice(0, 3) }
}
