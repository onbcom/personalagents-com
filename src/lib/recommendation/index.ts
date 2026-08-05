/**
 * The recommendation finder: loads evidence, loads the rubric, parses
 * answers, scores, and persists the session. This is the only module that
 * talks to Postgres for the finder; `rubric.ts` and `score.ts` stay pure and
 * database-free so they can be tested without one.
 */
import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { sql, sqlOne } from '../db'
import { publishableClaims } from '../evidence/publication'
import {
  IMPORTANCE_LEVELS,
  activeRubric,
  type ActiveRubric,
  type AnswerMap,
  type RubricDefinition,
} from './rubric'
import { computeRecommendation, type RecommendationResult, type ScoreableClaim } from './score'

export * from './rubric'
export * from './score'

// ---------------------------------------------------------------------------
// Loading claims — the enforcement of "the scoring code cannot read those
// fields"
// ---------------------------------------------------------------------------

type PlatformIdentityRow = { id: string; slug: string; name: string }

/**
 * The only SQL this module runs against `platforms`. It selects exactly the
 * three columns `ScoreableClaim` needs for platform identity — `id`, `slug`,
 * `name` — and nothing else. This is the literal, checkable form of the
 * public promise on /methodology/ that "the scoring code cannot read"
 * commercial, referral, sponsorship, or pricing-relationship fields: there is
 * no such column named in this string, so there is nothing for a future edit
 * to accidentally forward into `ScoreableClaim` without the diff being
 * visible right here. tests/unit/recommendation.test.ts asserts this string
 * contains none of those column names, and that `publishableClaims` (the
 * source of every other field on `ScoreableClaim`) is the only other query
 * this module runs.
 */
export const PLATFORM_IDENTITY_SQL = `SELECT id, slug, name FROM platforms WHERE id = ANY($1::uuid[])`

/**
 * Loads every claim the finder is allowed to score, joined to minimal
 * platform identity. `publishableClaims()` already applies the full
 * publication gate (approved, unexpired, published platform, no open
 * conflict) — this function adds nothing to what may be seen except the
 * platform's slug and name for display and tie-breaking.
 */
export async function loadScoreableClaims(): Promise<ScoreableClaim[]> {
  const claims = await publishableClaims()
  if (claims.length === 0) return []

  const platformIds = [...new Set(claims.map((c) => c.platformId))]
  const platforms = await sql<PlatformIdentityRow>(PLATFORM_IDENTITY_SQL, [platformIds])
  const identity = new Map(platforms.map((p) => [p.id, p]))

  const out: ScoreableClaim[] = []
  for (const claim of claims) {
    const platform = identity.get(claim.platformId)
    // The platform row could vanish between the two queries under concurrent
    // writes; skipping it rather than guessing its slug/name keeps this
    // function honest about only using data it actually has.
    if (!platform) continue
    out.push({
      platformId: claim.platformId,
      platformSlug: platform.slug,
      platformName: platform.name,
      claimId: claim.id,
      statement: claim.statement,
      sourceUrl: claim.sourceUrl,
      attribute: claim.attribute,
      valueText: claim.valueText,
      // `pg` returns NUMERIC as a string to avoid silent precision loss.
      // Converting a fixed decimal string with Number() always yields the
      // same float, so this conversion does not introduce nondeterminism.
      valueNumber: claim.valueNumber === null ? null : Number(claim.valueNumber),
      valueBoolean: claim.valueBoolean,
      unit: claim.unit,
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// Parsing answers
// ---------------------------------------------------------------------------

export type ParsedAnswers =
  | { ok: true; answers: AnswerMap }
  | { ok: false; error: string }

/**
 * Validates raw `[key, value]` pairs (from `URLSearchParams` or `FormData`)
 * against the given rubric's criterion keys and the fixed importance
 * vocabulary. Unknown keys, unknown values, and duplicate keys are rejected
 * outright rather than coerced or silently dropped, per the spec: an answer
 * this function cannot make sense of must not be guessed at.
 */
const importanceLevelSchema = z.enum(IMPORTANCE_LEVELS)

export function parseAnswers(
  rubric: RubricDefinition,
  entries: Iterable<readonly [string, string]>,
): ParsedAnswers {
  // Null-prototype: `raw['__proto__'] = v` on an object literal reassigns the
  // prototype instead of creating an own property, so a query string carrying
  // that key would be silently dropped here rather than rejected below as the
  // unknown key it is.
  const raw = Object.create(null) as Record<string, string>
  for (const [key, value] of entries) {
    if (Object.hasOwn(raw, key)) {
      return { ok: false, error: `duplicate answer for "${key}"` }
    }
    raw[key] = value
  }

  // A plain `z.record(z.enum(validKeys), ...)` was tried and rejected here:
  // Zod treats an enum key schema as exhaustive (like TypeScript's
  // `Record<K, V>`) and requires every key present, which is wrong for a
  // partial questionnaire where most criteria are legitimately unanswered.
  // Key membership is therefore checked against the rubric explicitly, and
  // Zod validates only the part it is suited to: each individual value
  // against the fixed importance vocabulary.
  const validKeys = new Set(rubric.criteria.map((c) => c.key))
  const answers: AnswerMap = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!validKeys.has(key)) {
      return { ok: false, error: `"${key}" does not name a criterion in the active rubric` }
    }
    const parsed = importanceLevelSchema.safeParse(value)
    if (!parsed.success) {
      return { ok: false, error: `"${key}" has an answer outside ${IMPORTANCE_LEVELS.join('/')}` }
    }
    answers[key] = parsed.data
  }
  return { ok: true, answers }
}

// ---------------------------------------------------------------------------
// Persisting a session
// ---------------------------------------------------------------------------

/**
 * How long a session stays actionable. A capability that never expires is one
 * that leaks eventually; a shortlist is worth emailing for weeks, not forever.
 */
const SESSION_ACCESS_TTL_MS = 30 * 24 * 60 * 60 * 1000

export type IssuedSession = {
  sessionId: string
  /** Raw token, returned exactly once. Only its hash is stored. */
  accessToken: string
}

/**
 * Records the answers, the rubric version that scored them, and the result —
 * so a past recommendation can be explained later exactly as it was given.
 * Deliberately takes no IP address and no email: the spec requires this
 * session to identify neither, and the column set in
 * migrations/0004_site.sql has no place to put them.
 *
 * Returns the session id together with a one-time access token. The token is
 * the only thing that will later prove a caller owns this session: the id is a
 * name and can be guessed or enumerated, so nothing that acts on a session —
 * emailing its summary, attaching a contact request to it — may accept the id
 * alone. Only the token's SHA-256 hash is stored (migrations/0009), so this
 * return value is the single moment the raw token exists anywhere.
 *
 * Only ever called with a rubric that came from a real `rubric_versions` row
 * (`source: 'db'`): `rubric_version` is a foreign key to that table, and
 * `DEFAULT_RUBRIC_VERSION` has no corresponding row, so attempting this with
 * the in-memory default would violate the constraint.
 */
export async function persistRecommendationSession(params: {
  rubricVersion: string
  answers: AnswerMap
  result: RecommendationResult
}): Promise<IssuedSession> {
  const accessToken = randomBytes(32).toString('hex')
  const expiresAt = new Date(Date.now() + SESSION_ACCESS_TTL_MS)

  const row = await sqlOne<{ id: string }>(
    `INSERT INTO recommendation_sessions
       (rubric_version, answers, result, option_count, access_token_sha256, access_expires_at)
     VALUES ($1, $2::jsonb, $3::jsonb, $4, $5, $6)
     RETURNING id`,
    [
      params.rubricVersion,
      JSON.stringify(params.answers),
      JSON.stringify(params.result),
      params.result.options.length,
      createHash('sha256').update(accessToken).digest('hex'),
      expiresAt,
    ],
  )
  if (!row) throw new Error('recommendation_sessions insert returned no row')

  return { sessionId: row.id, accessToken }
}

// ---------------------------------------------------------------------------
// Orchestration for the /quiz/ page
// ---------------------------------------------------------------------------

export type FinderRun =
  | { status: 'unavailable'; reason: string }
  | { status: 'unanswered'; rubricVersion: string; rubric: RubricDefinition; error?: string }
  | {
      status: 'answered'
      rubricVersion: string
      rubric: RubricDefinition
      answers: AnswerMap
      result: RecommendationResult
      /**
       * Present only when the session was actually recorded. Null means the
       * finder ran against the in-memory default rubric (nothing to persist)
       * or the insert failed — either way there is no session to email, and
       * the page must not offer to.
       */
      session: IssuedSession | null
    }

/**
 * Runs the whole finder for one page render: loads the active rubric and the
 * currently scoreable claims, and — only if the visitor supplied at least one
 * answer — scores and (best-effort) persists a session.
 *
 * Every database failure (no `DATABASE_URL` at build time, Neon unreachable,
 * an unexpected query error) is caught here and turned into `'unavailable'`
 * rather than thrown, so the page can render the honest "the research record
 * is still being built" state instead of crashing the build or showing a
 * visitor a stack trace.
 */
export async function runFinder(
  entries: Iterable<readonly [string, string]>,
): Promise<FinderRun> {
  let rubric: ActiveRubric
  let claims: ScoreableClaim[]
  try {
    ;[rubric, claims] = await Promise.all([activeRubric(), loadScoreableClaims()])
  } catch (error) {
    return {
      status: 'unavailable',
      reason: error instanceof Error ? error.message : 'Unknown error loading the finder.',
    }
  }

  const entryList = [...entries]
  if (entryList.length === 0) {
    return { status: 'unanswered', rubricVersion: rubric.version, rubric: rubric.definition }
  }

  const parsed = parseAnswers(rubric.definition, entryList)
  if (!parsed.ok) {
    return {
      status: 'unanswered',
      rubricVersion: rubric.version,
      rubric: rubric.definition,
      error: parsed.error,
    }
  }

  const result = computeRecommendation(claims, rubric.definition, parsed.answers)

  let session: IssuedSession | null = null
  if (rubric.source === 'db') {
    try {
      session = await persistRecommendationSession({
        rubricVersion: rubric.version,
        answers: parsed.answers,
        result,
      })
    } catch (error) {
      // A visitor's recommendation must render even if the session-log
      // insert has a transient problem; the log is for our own records, not
      // a precondition of the answer being useful to them.
      console.error('[recommendation] failed to persist session', error)
    }
  }

  return {
    status: 'answered',
    rubricVersion: rubric.version,
    rubric: rubric.definition,
    answers: parsed.answers,
    result,
    session,
  }
}
