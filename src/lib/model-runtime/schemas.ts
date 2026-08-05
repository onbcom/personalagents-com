/**
 * Job briefs and result shapes.
 *
 * These schemas are the trust boundary. A result arriving from the Hermes worker
 * or pasted in by an operator is untrusted input in exactly the same way a form
 * post is, and is parsed — not cast — before anything touches it.
 *
 * The shapes deliberately mirror the evidence schema: every finding must carry a
 * source URL and a verbatim excerpt, because migrations/0002_evidence.sql makes
 * an unsourced claim unrepresentable. A result that cannot become a claim is
 * rejected here rather than half-imported later.
 */
import { z } from 'zod'

/**
 * Bumped when a result shape changes incompatibly. Stored alongside every result
 * so an old payload stays interpretable after the schema moves on.
 */
export const RESULT_SCHEMA_VERSION = 'research-result/1'

export const JobKind = z.enum([
  'deep_research',
  'claim_extraction',
  'source_capture',
  'claim_recheck',
])
export type JobKind = z.infer<typeof JobKind>

export const JobStatus = z.enum([
  'pending',
  'leased',
  'submitted',
  'succeeded',
  'failed',
  'dead_letter',
  'cancelled',
])
export type JobStatus = z.infer<typeof JobStatus>

export const SourceType = z.enum([
  'vendor_doc',
  'vendor_pricing',
  'vendor_terms',
  'third_party',
  'regulatory',
  'manual_note',
])

/**
 * Only http(s). A `file:` or `data:` URL in a result would either point at
 * nothing a reader can check or smuggle content past the capture step.
 */
const HttpUrl = z.string().refine(
  (value) => {
    try {
      const { protocol } = new URL(value)
      return protocol === 'http:' || protocol === 'https:'
    } catch {
      return false
    }
  },
  { message: 'Source URL must be an absolute http or https URL.' },
)

// ---------------------------------------------------------------------------
// Briefs (what goes out)
// ---------------------------------------------------------------------------

export const ResearchBrief = z.object({
  platformSlug: z.string().min(1),
  platformName: z.string().min(1),
  /** The specific questions to answer. Open-ended research produces unsourceable prose. */
  questions: z.array(z.string().min(1)).min(1).max(40),
  /** Attributes the rubric needs, so a result can be scored without re-asking. */
  requiredAttributes: z.array(z.string().min(1)).max(60).default([]),
  /** Sources already captured, so the operator does not re-fetch them. */
  knownSourceUrls: z.array(HttpUrl).max(60).default([]),
  notes: z.string().max(4000).optional(),
})
export type ResearchBrief = z.infer<typeof ResearchBrief>

// ---------------------------------------------------------------------------
// Results (what comes back)
// ---------------------------------------------------------------------------

/**
 * One atomic finding.
 *
 * `sourceExcerpt` is required and must be verbatim: it is what a reviewer reads
 * against the captured snapshot. A finding without one cannot be checked, and an
 * uncheckable finding is worse than no finding at all.
 */
export const ResultFinding = z
  .object({
    attribute: z
      .string()
      .min(1)
      .max(120)
      .regex(
        /^[a-z0-9_.]+$/,
        'Attribute must be a machine key: lower-case letters, digits, dot, underscore.',
      ),
    statement: z.string().min(1).max(600),
    sourceUrl: HttpUrl,
    sourceTitle: z.string().max(300).optional(),
    sourceType: SourceType,
    sourceExcerpt: z.string().min(1).max(4000),

    valueText: z.string().max(600).optional(),
    valueNumber: z.number().finite().optional(),
    valueBoolean: z.boolean().optional(),
    unit: z.string().max(40).optional(),

    /** How long this fact can be trusted before it must be re-verified. */
    validForDays: z.number().int().min(1).max(365).default(90),
  })
  .strict()
  .refine(
    (f) =>
      f.valueText !== undefined ||
      f.valueNumber !== undefined ||
      f.valueBoolean !== undefined,
    {
      message:
        'A finding must carry at least one machine-comparable value, otherwise the rubric cannot use it.',
    },
  )
export type ResultFinding = z.infer<typeof ResultFinding>

export const ResearchResult = z
  .object({
    schemaVersion: z.literal(RESULT_SCHEMA_VERSION),
    platformSlug: z.string().min(1),
    findings: z.array(ResultFinding).max(200),
    /** Questions the operator could not answer from a citable source. */
    unanswered: z.array(z.string().min(1)).max(40).default([]),
    /** Free-text context for the reviewer. Never published. */
    operatorNotes: z.string().max(8000).optional(),
  })
  .strict()
export type ResearchResult = z.infer<typeof ResearchResult>

/**
 * Parses an untrusted result.
 *
 * Returns a discriminated result rather than throwing, because the caller is
 * usually a route handler that must turn a failure into a 422 with field-level
 * messages rather than a stack trace.
 */
export function parseResearchResult(
  input: unknown,
): { ok: true; value: ResearchResult } | { ok: false; issues: string[] } {
  const parsed = ResearchResult.safeParse(input)
  if (parsed.success) return { ok: true, value: parsed.data }

  return {
    ok: false,
    issues: parsed.error.issues.map(
      (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
    ),
  }
}
