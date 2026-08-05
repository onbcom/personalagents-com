/**
 * The recommendation rubric.
 *
 * A rubric is data (`rubric_versions.definition`, JSONB), not code, so that a
 * past recommendation can be replayed exactly as it was produced and so that
 * changing what the finder weighs never requires a deploy. This module is the
 * schema that data must satisfy, validated with Zod before anything scores
 * against it — an invalid row in the database must fail loudly here rather
 * than produce a silently wrong recommendation.
 *
 * `activeRubric()` loads the single active row (see the partial unique index
 * `rubric_versions_single_active` in migrations/0004_site.sql, which makes two
 * active rubrics a constraint violation rather than an application bug to
 * avoid). `DEFAULT_RUBRIC` exists only so the finder has something to score
 * against before a human has ever seeded a rubric row — it is never written to
 * the database, and a session scored against it is never persisted (see
 * index.ts) because `recommendation_sessions.rubric_version` has a foreign key
 * to `rubric_versions.version`, and no such row exists for the default.
 */
import { z } from 'zod'
import { sqlOne } from '../db'

// ---------------------------------------------------------------------------
// Criteria
// ---------------------------------------------------------------------------

export const SCORING_MODES = [
  'boolean_match',
  'numeric_lower_better',
  'numeric_higher_better',
  'text_enum',
] as const
export type ScoringMode = (typeof SCORING_MODES)[number]

const CriterionBase = z.object({
  /**
   * Stable identifier, used as the answer key and as the question's form field
   * name.
   *
   * Underscore-prefixed names are reserved: /quiz/ round-trips its own state
   * through the query string under `_`-prefixed keys and strips them before
   * scoring. A criterion sharing that namespace would have its answer stripped
   * along with them, so the visitor would be scored as having skipped a
   * question they actually answered — silently, with a plausible-looking
   * result. Rejecting the key here makes that impossible instead of leaving it
   * to be noticed.
   */
  key: z
    .string()
    .min(1)
    .regex(/^[a-z][a-z0-9_]*$/, 'must start with a letter and use only a-z, 0-9 and _'),
  /** Public-facing question/criterion label. */
  label: z.string().min(1),
  /** The claim `attribute` this criterion reads. One criterion, one attribute. */
  attribute: z.string().min(1),
  /** Relative importance before the visitor's own weighting is applied. */
  weight: z.number().positive(),
})

/**
 * Each scoring mode carries only the parameters it needs to turn a claim's
 * value into a 0..1 score, so an invalid combination (e.g. a numeric range
 * with `min >= max`) is rejected at load time instead of producing NaN or a
 * silently backwards scale at scoring time.
 */
export const RubricCriterionSchema = z.discriminatedUnion('mode', [
  CriterionBase.extend({
    mode: z.literal('boolean_match'),
    /** The boolean value that counts as a full match. */
    target: z.boolean(),
  }),
  CriterionBase.extend({
    mode: z.literal('numeric_lower_better'),
    min: z.number(),
    max: z.number(),
  }).refine((c) => c.max > c.min, { message: 'max must exceed min', path: ['max'] }),
  CriterionBase.extend({
    mode: z.literal('numeric_higher_better'),
    min: z.number(),
    max: z.number(),
  }).refine((c) => c.max > c.min, { message: 'max must exceed min', path: ['max'] }),
  CriterionBase.extend({
    mode: z.literal('text_enum'),
    /** Normalized (trimmed, lower-cased) claim text -> score. Unlisted values score 0. */
    scores: z.record(z.string(), z.number().min(0).max(1)),
  }),
])
export type RubricCriterion = z.infer<typeof RubricCriterionSchema>

export const RubricDefinitionSchema = z
  .object({ criteria: z.array(RubricCriterionSchema).min(1) })
  .refine((def) => new Set(def.criteria.map((c) => c.key)).size === def.criteria.length, {
    message: 'criterion keys must be unique',
    path: ['criteria'],
  })
export type RubricDefinition = z.infer<typeof RubricDefinitionSchema>

// ---------------------------------------------------------------------------
// Answer vocabulary
// ---------------------------------------------------------------------------

/**
 * The only values a visitor's answer to a criterion may take. `skip` removes
 * the criterion from that session's scoring entirely — it is not the same as
 * answering and getting a zero, because the visitor never asked about it.
 */
export const IMPORTANCE_LEVELS = ['skip', 'nice_to_have', 'important', 'required'] as const
export type ImportanceLevel = (typeof IMPORTANCE_LEVELS)[number]

/**
 * How much an answer scales a criterion's base weight. `required` is a strong
 * multiplier, not a hard filter: the finder never eliminates a platform for
 * failing one criterion, because a single low-weighted signal outvoting an
 * otherwise strong match would be a harder claim to explain than the
 * methodology page's promise of a shown, auditable reason supports.
 */
export const IMPORTANCE_MULTIPLIER: Record<ImportanceLevel, number> = {
  skip: 0,
  nice_to_have: 1,
  important: 2,
  required: 4,
}

export type AnswerMap = Record<string, ImportanceLevel>

// ---------------------------------------------------------------------------
// Default rubric — used only when no rubric row has been seeded
// ---------------------------------------------------------------------------

export const DEFAULT_RUBRIC_VERSION = 'default-v0'

/**
 * Exercises all four scoring modes so the finder is fully functional (and
 * fully tested) before any human has written a real rubric row. The attribute
 * names are placeholders a future rubric author is expected to replace with
 * whatever the claims-taxonomy actually records.
 */
export const DEFAULT_RUBRIC: RubricDefinition = {
  criteria: [
    {
      key: 'local_data_storage',
      label: 'Keeps data stored locally rather than in a vendor cloud',
      attribute: 'local_data_storage',
      mode: 'boolean_match',
      target: true,
      weight: 3,
    },
    {
      key: 'monthly_cost',
      label: 'Lower monthly cost',
      attribute: 'monthly_price_usd',
      mode: 'numeric_lower_better',
      min: 0,
      max: 200,
      weight: 2,
    },
    {
      key: 'integration_breadth',
      label: 'Number of supported integrations',
      attribute: 'integration_count',
      mode: 'numeric_higher_better',
      min: 0,
      max: 50,
      weight: 2,
    },
    {
      key: 'support_tier',
      label: 'Level of vendor support included',
      attribute: 'support_level',
      mode: 'text_enum',
      scores: { community: 0.2, standard: 0.5, priority: 0.8, dedicated: 1 },
      weight: 1,
    },
  ],
}

// ---------------------------------------------------------------------------
// Loading the active rubric
// ---------------------------------------------------------------------------

export type ActiveRubric = {
  version: string
  definition: RubricDefinition
  /**
   * `'db'` when this came from a real `rubric_versions` row (safe to
   * reference from a persisted `recommendation_sessions.rubric_version`);
   * `'default'` when the table has no active row and `DEFAULT_RUBRIC` was
   * used instead (never safe to reference — see the module comment).
   */
  source: 'db' | 'default'
}

type RubricRow = { version: string; definition: unknown }

/**
 * Loads the single active rubric row and validates its `definition` JSONB
 * against `RubricDefinitionSchema`. Falls back to `DEFAULT_RUBRIC` when the
 * table is empty, so the finder works before Phase 1 rubric-authoring tooling
 * exists. A malformed active row is not caught and falls back silently — it
 * throws, because a rubric that fails its own schema is a data bug that
 * should stop scoring, not one this function should paper over.
 */
export async function activeRubric(): Promise<ActiveRubric> {
  const row = await sqlOne<RubricRow>(
    `SELECT version, definition FROM rubric_versions WHERE active LIMIT 1`,
  )
  if (!row) {
    return { version: DEFAULT_RUBRIC_VERSION, definition: DEFAULT_RUBRIC, source: 'default' }
  }
  return {
    version: row.version,
    definition: RubricDefinitionSchema.parse(row.definition),
    source: 'db',
  }
}
