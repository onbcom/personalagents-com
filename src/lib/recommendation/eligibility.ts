/**
 * Deterministic eligibility filtering — new in Phase 5, not derived from
 * SPEC.md (see .planning/phases/05-integration-preview/05-01-PLAN.md).
 *
 * This module answers a different question than score.ts: not "how well
 * does this platform fit the visitor's preferences" but "is this platform
 * even capable of doing what the visitor asked for at all." Three gates —
 * context fit, control-boundary, required-app support — run BEFORE
 * preference scoring and are hard exclusions, not weighted signals.
 *
 * The fail-closed rule (INTPREV-08): a platform with no claim for a
 * required-evidence attribute is EXCLUDED, the same as a platform whose
 * claim actively fails the gate. Silence is never treated as passing. This
 * is the opposite of score.ts's `rawCriterionScore`, which treats a missing
 * claim as "exclude this one criterion, keep scoring the rest" — here a
 * missing claim on any of the three gates excludes the whole platform,
 * because eligibility is about capability, not preference.
 */
import type { ScoreableClaim } from './score'

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

export const APP_KEYS = ['email', 'calendar', 'crm', 'documents', 'browser'] as const
export type AppKey = (typeof APP_KEYS)[number]

/**
 * Ordinal order, lowest autonomy to highest. A platform verified at a given
 * level is assumed capable of also running at every lower level — advising
 * is strictly easier than acting autonomously — so eligibility compares
 * ranks with >=, not equality.
 */
export const CONTROL_LEVELS = ['advise', 'prepare', 'approve', 'autonomous'] as const
export type ControlLevel = (typeof CONTROL_LEVELS)[number]

export function controlLevelRank(level: ControlLevel): number {
  return CONTROL_LEVELS.indexOf(level)
}

export type FinderContext = 'personal' | 'business'

// ---------------------------------------------------------------------------
// Input / output
// ---------------------------------------------------------------------------

export type EligibilityInput = {
  context: FinderContext
  controlLevel: ControlLevel
  requiredApps: readonly AppKey[]
}

export type EligibilityResult = {
  /** Subset of the input claims: every claim for a platform that passed every gate. */
  eligibleClaims: ScoreableClaim[]
  eligiblePlatformIds: ReadonlySet<string>
  /** Distinct platformId count in the input claims, regardless of eligibility outcome. */
  totalPlatformsConsidered: number
}

// ---------------------------------------------------------------------------
// Gates
// ---------------------------------------------------------------------------

function passesContextGate(
  byAttribute: Map<string, ScoreableClaim>,
  context: FinderContext,
): boolean {
  const claim = byAttribute.get('fits_context')
  // No claim => fail closed, excluded.
  if (!claim || claim.valueText === null) return false
  const value = claim.valueText
  return value === context || value === 'both'
}

function passesControlGate(
  byAttribute: Map<string, ScoreableClaim>,
  requestedLevel: ControlLevel,
): boolean {
  const claim = byAttribute.get('control_boundary_max')
  if (!claim || claim.valueText === null) return false
  // A claim value outside the known vocabulary carries no usable evidence —
  // treated the same as no claim at all (fail closed), never assumed to
  // rank highest.
  if (!(CONTROL_LEVELS as readonly string[]).includes(claim.valueText)) return false
  const claimLevel = claim.valueText as ControlLevel
  return controlLevelRank(claimLevel) >= controlLevelRank(requestedLevel)
}

function passesAppsGate(
  byAttribute: Map<string, ScoreableClaim>,
  requiredApps: readonly AppKey[],
): boolean {
  // An empty requiredApps array imposes no constraint at all — the visitor
  // picked "not sure" or skipped the question.
  for (const app of requiredApps) {
    const claim = byAttribute.get(`supports_app_${app}`)
    if (!claim || claim.valueBoolean !== true) return false
  }
  return true
}

// ---------------------------------------------------------------------------
// applyEligibility
// ---------------------------------------------------------------------------

export function applyEligibility(
  claims: readonly ScoreableClaim[],
  input: EligibilityInput,
): EligibilityResult {
  // Group claims by platform first, mirroring the grouping pattern in
  // score.ts's computeRecommendation, so gate evaluation and the eventual
  // eligibleClaims membership are both keyed off the same structure.
  type PlatformGroup = { claims: ScoreableClaim[]; byAttribute: Map<string, ScoreableClaim> }
  const platforms = new Map<string, PlatformGroup>()
  for (const claim of claims) {
    let group = platforms.get(claim.platformId)
    if (!group) {
      group = { claims: [], byAttribute: new Map() }
      platforms.set(claim.platformId, group)
    }
    group.claims.push(claim)
    // Mirrors score.ts's tie-break: the lexicographically smallest claimId
    // wins when more than one claim on the same platform shares an
    // attribute, so gate evaluation does not depend on input order.
    const existing = group.byAttribute.get(claim.attribute)
    if (!existing || claim.claimId < existing.claimId) {
      group.byAttribute.set(claim.attribute, claim)
    }
  }

  const eligiblePlatformIds = new Set<string>()
  const eligibleClaims: ScoreableClaim[] = []

  for (const [platformId, group] of platforms) {
    const eligible =
      passesContextGate(group.byAttribute, input.context) &&
      passesControlGate(group.byAttribute, input.controlLevel) &&
      passesAppsGate(group.byAttribute, input.requiredApps)

    if (!eligible) continue

    eligiblePlatformIds.add(platformId)
    // The FULL claim set for eligible platforms, not just the three gating
    // claims, so computeRecommendation still has every attribute to score
    // against.
    eligibleClaims.push(...group.claims)
  }

  return {
    eligibleClaims,
    eligiblePlatformIds,
    totalPlatformsConsidered: platforms.size,
  }
}
