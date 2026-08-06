/**
 * The five-outcome decision function — new in Phase 5, not derived from
 * SPEC.md (see .planning/phases/05-integration-preview/05-01-PLAN.md).
 *
 * INTPREV-09 requires every finder run to resolve to exactly one of five
 * named outcomes, so a visitor is never shown an ambiguous or partial
 * result. The decision order below is fixed and evaluated top to bottom;
 * the first matching rule wins. `'unavailable'` is deliberately never
 * produced here — it is reserved for the caller (finder-service.ts) to
 * return directly when claims/rubric loading itself fails, matching the
 * existing 'unavailable' branch in index.ts's runFinder().
 */
import type { EligibilityResult, ControlLevel, AppKey } from './eligibility'
import type { RecommendationOption, RecommendationResult } from './score'

export const FINDER_OUTCOMES = [
  'matched',
  'simpler_tool',
  'needs_clarification',
  'no_match',
  'unavailable',
] as const
export type FinderOutcomeKind = (typeof FINDER_OUTCOMES)[number]

export type FinderOutcome =
  | { kind: 'matched'; options: RecommendationOption[] }
  | { kind: 'simpler_tool'; options: RecommendationOption[]; note: string }
  | { kind: 'needs_clarification'; missing: string[] }
  | { kind: 'no_match' }
  | { kind: 'unavailable'; reason: string }

/**
 * The lightest-weight involvement (advise) with no named required
 * connection is the signal that a full agent platform may be more than the
 * visitor's task needs — a checklist or single-purpose tool might suffice.
 * This is advisory, not exclusionary: the same scored options are returned
 * alongside the note, so the visitor can still act on them if they want a
 * full platform anyway.
 */
const SIMPLER_TOOL_NOTE =
  'A full agent platform may be more than this task needs — a checklist or a single-purpose tool might be enough. These platforms would still work if you want one anyway.'

export function determineOutcome(params: {
  validationErrors: string[]
  eligibility: EligibilityResult
  scoring: RecommendationResult
  controlLevel: ControlLevel
  requiredApps: readonly AppKey[]
}): FinderOutcome {
  // 1. A validation failure short-circuits every later check — there is
  // nothing meaningful to say about eligibility or scoring when the input
  // itself could not be parsed.
  if (params.validationErrors.length > 0) {
    return { kind: 'needs_clarification', missing: params.validationErrors }
  }

  // 2. No platform survived the deterministic eligibility gates at all.
  if (params.eligibility.eligiblePlatformIds.size === 0) {
    return { kind: 'no_match' }
  }

  // 3. There IS an eligible platform on constraint grounds, but not enough
  // preference signal was given to rank it — the fix is answering at least
  // one preference question, not changing task/context/control.
  if (params.scoring.options.length === 0) {
    return { kind: 'needs_clarification', missing: ['preferences'] }
  }

  // 4. Visitor asked for the lightest-weight involvement and named no
  // required connections — surface the simpler-tool note alongside the
  // same options, rather than replacing them.
  if (params.controlLevel === 'advise' && params.requiredApps.length === 0) {
    return { kind: 'simpler_tool', options: params.scoring.options, note: SIMPLER_TOOL_NOTE }
  }

  // 5. Otherwise: a genuine match.
  return { kind: 'matched', options: params.scoring.options }
}
