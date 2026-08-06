/**
 * The finder service entry point — new in Phase 5, not derived from
 * SPEC.md (see .planning/phases/05-integration-preview/05-01-PLAN.md).
 *
 * This is the one typed, server-only module the redesigned web finder
 * (05-05) calls, and that the eventual Aileen voice path can reuse later
 * without modification (INTPREV-06). It composes, in fixed order:
 * parseFinderInput -> applyEligibility -> computeRecommendation ->
 * determineOutcome — deterministic eligibility always runs before
 * preference scoring, never after or in its place (INTPREV-07).
 *
 * Pure with respect to its arguments — no I/O here. The caller loads
 * claims/rubric (e.g. via loadScoreableClaims()/activeRubric() from
 * index.ts) and passes them in, the same separation index.ts already
 * establishes between orchestration (I/O) and pure computation. This file
 * must never import '../db' directly, keeping it as testable without a
 * database as score.ts and rubric.ts already are.
 */
import {
  APP_KEYS,
  CONTROL_LEVELS,
  applyEligibility,
  type AppKey,
  type ControlLevel,
  type EligibilityResult,
  type FinderContext,
} from './eligibility'
import { determineOutcome, type FinderOutcome } from './outcome'
import { computeRecommendation, type ScoreableClaim } from './score'
import type { AnswerMap, RubricDefinition } from './rubric'
import { parseAnswers } from './index'

// ---------------------------------------------------------------------------
// Raw input parsing
// ---------------------------------------------------------------------------

export type FinderInputRaw = Record<string, string | string[] | undefined>

export type ParsedFinderInput =
  | {
      ok: true
      input: {
        task: string
        context: FinderContext
        controlLevel: ControlLevel
        requiredApps: AppKey[]
        rubricAnswers: AnswerMap
      }
    }
  | { ok: false; missing: string[] }

const MAX_TASK_LENGTH = 500

/** Keys parseFinderInput interprets structurally, never treated as a rubric answer. */
const RESERVED_KEYS = new Set(['task', 'context', 'controlLevel', 'apps'])

function isFinderContext(value: string): value is FinderContext {
  return value === 'personal' || value === 'business'
}

function isControlLevel(value: string): value is ControlLevel {
  return (CONTROL_LEVELS as readonly string[]).includes(value)
}

function isAppKey(value: string): value is AppKey {
  return (APP_KEYS as readonly string[]).includes(value)
}

/**
 * Validates raw entries into the structured shape the eligibility/outcome
 * functions need. Required: non-empty `task` (trimmed, 1..500 chars),
 * `context` in FinderContext, `controlLevel` in CONTROL_LEVELS.
 * `requiredApps` defaults to [] when absent or set to "not_sure".
 * rubricAnswers reuses parseAnswers() from src/lib/recommendation/index.ts
 * against the active rubric, one candidate entry at a time — an invalid
 * rubric answer is dropped from rubricAnswers rather than failing the
 * whole input, because a rubric preference is optional while task/context/
 * controlLevel are not.
 */
export function parseFinderInput(
  raw: FinderInputRaw,
  rubric: RubricDefinition,
): ParsedFinderInput {
  const missing: string[] = []

  const taskRaw = raw.task
  const task = typeof taskRaw === 'string' ? taskRaw.trim() : ''
  if (task.length === 0 || task.length > MAX_TASK_LENGTH) missing.push('task')

  const contextRaw = raw.context
  const context =
    typeof contextRaw === 'string' && isFinderContext(contextRaw) ? contextRaw : undefined
  if (!context) missing.push('context')

  const controlLevelRaw = raw.controlLevel
  const controlLevel =
    typeof controlLevelRaw === 'string' && isControlLevel(controlLevelRaw)
      ? controlLevelRaw
      : undefined
  if (!controlLevel) missing.push('controlLevel')

  if (missing.length > 0) return { ok: false, missing }

  // requiredApps: [] on absent, "not_sure", or any value outside APP_KEYS.
  const appsRaw = raw.apps
  let requiredApps: AppKey[] = []
  if (Array.isArray(appsRaw)) {
    requiredApps = appsRaw.filter(isAppKey)
  } else if (typeof appsRaw === 'string' && appsRaw !== 'not_sure' && isAppKey(appsRaw)) {
    requiredApps = [appsRaw]
  }

  // rubricAnswers: each non-reserved string-valued entry is validated
  // independently through parseAnswers(); a rejected entry is dropped, not
  // fatal to the whole parse.
  const rubricAnswers: AnswerMap = {}
  for (const [key, value] of Object.entries(raw)) {
    if (RESERVED_KEYS.has(key)) continue
    if (typeof value !== 'string') continue
    const parsed = parseAnswers(rubric, [[key, value]])
    if (parsed.ok) Object.assign(rubricAnswers, parsed.answers)
  }

  // TypeScript cannot narrow `context`/`controlLevel` from the `missing`
  // pushes above; the `missing.length > 0` early return guarantees both are
  // defined here.
  return {
    ok: true,
    input: { task, context: context!, controlLevel: controlLevel!, requiredApps, rubricAnswers },
  }
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

const EMPTY_ELIGIBILITY: EligibilityResult = {
  eligibleClaims: [],
  eligiblePlatformIds: new Set(),
  totalPlatformsConsidered: 0,
}

/**
 * The one entry point both the web finder (05-05) and, eventually, Aileen
 * will call. Pure with respect to its arguments — the caller loads
 * claims/rubric and passes them in.
 */
export function runFinderService(params: {
  raw: FinderInputRaw
  claims: readonly ScoreableClaim[]
  rubric: RubricDefinition
}): FinderOutcome {
  const parsed = parseFinderInput(params.raw, params.rubric)

  if (!parsed.ok) {
    // Eligibility never ran — pass an empty/placeholder result so
    // determineOutcome's validation-error branch (rule 1) is the only one
    // that can fire.
    return determineOutcome({
      validationErrors: parsed.missing,
      eligibility: EMPTY_ELIGIBILITY,
      scoring: { options: [] },
      controlLevel: 'advise',
      requiredApps: [],
    })
  }

  const eligibility = applyEligibility(params.claims, {
    context: parsed.input.context,
    controlLevel: parsed.input.controlLevel,
    requiredApps: parsed.input.requiredApps,
  })

  const scoring = computeRecommendation(
    eligibility.eligibleClaims,
    params.rubric,
    parsed.input.rubricAnswers,
  )

  return determineOutcome({
    validationErrors: [],
    eligibility,
    scoring,
    controlLevel: parsed.input.controlLevel,
    requiredApps: parsed.input.requiredApps,
  })
}
