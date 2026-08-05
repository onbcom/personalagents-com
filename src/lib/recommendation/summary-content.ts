/**
 * The emailed recommendation summary, rendered deterministically.
 *
 * This module is the reason an emailed summary can be trusted the same way a
 * public page can. Three properties, all enforced by construction rather than
 * by review:
 *
 *   1. It cannot produce a recommendation. There is no scoring here and no
 *      access to claims by attribute — the only ranking it can print is the
 *      one already recorded in `recommendation_sessions.result`. A bug in this
 *      file can garble a summary; it cannot invent a different answer than the
 *      visitor was shown.
 *   2. It cannot print an unpublished claim. Every quoted statement comes from
 *      `publishableEvidence`, which the caller builds from
 *      `publishableClaims()` at send time. A claim that has since expired,
 *      been withdrawn, or fallen into an open conflict is simply absent from
 *      that map, and this module then names the criterion as withheld instead
 *      of repeating what it used to say. The stored statement in the session
 *      is never used as a fallback — that is the whole point.
 *   3. It is pure. No wall clock (`generatedAt` is passed in), no locale
 *      (dates are formatted as ISO calendar days in UTC), no randomness, no
 *      I/O. The same session and the same evidence produce byte-identical
 *      text and HTML, which is what makes a summary reproducible months later
 *      when someone asks why they were told what they were told.
 *
 * Nothing here consults a model. The prose is fixed English assembled from
 * stored data; the only variable text is a claim statement a human reviewer
 * approved.
 */
import type { RecommendationResult } from './score'

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

/**
 * One claim as it stands right now: the wording currently approved, where it
 * came from, and when it was last verified. Deliberately not the shape stored
 * in the session — a summary quotes the record as it is at send time, not as
 * it was when the visitor answered.
 */
export type SummaryEvidence = {
  claimId: string
  statement: string
  sourceUrl: string
  verifiedAt: Date
}

export type SummaryInput = {
  sessionId: string
  sessionCreatedAt: Date
  rubricVersion: string
  /** Exactly as stored in `recommendation_sessions.result`. Never recomputed. */
  result: RecommendationResult
  /** Claims publishable at send time, keyed by claim id. */
  publishableEvidence: ReadonlyMap<string, SummaryEvidence>
  generatedAt: Date
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

export type SummaryConfidence = 'high' | 'moderate' | 'limited' | 'none'

export type SummaryEmail = {
  subject: string
  text: string
  html: string
  confidence: SummaryConfidence
  /** Share of answered factors that could still be evidenced, 0..1. */
  coverage: number
  /** Claim ids actually quoted, in first-appearance order. */
  citedClaimIds: string[]
  /** Claim ids the session cited but that may no longer be shown. */
  withheldClaimIds: string[]
}

/**
 * The coverage thresholds behind the confidence label, exported so the email
 * itself can state them and a test can assert the label matches the rule
 * rather than a hand-written string.
 */
export const SUMMARY_CONFIDENCE_THRESHOLDS = { high: 0.8, moderate: 0.5 } as const

function confidenceFor(coverage: number): SummaryConfidence {
  if (coverage <= 0) return 'none'
  if (coverage >= SUMMARY_CONFIDENCE_THRESHOLDS.high) return 'high'
  if (coverage >= SUMMARY_CONFIDENCE_THRESHOLDS.moderate) return 'moderate'
  return 'limited'
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

/**
 * ISO calendar day in UTC. `toLocaleDateString` would render differently
 * depending on the server's locale and timezone, which would make two sends of
 * the same summary disagree about the date a claim was verified.
 */
function isoDay(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

// ---------------------------------------------------------------------------
// Building
// ---------------------------------------------------------------------------

type Line =
  | { kind: 'heading'; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'option'; text: string }
  | { kind: 'point'; text: string; href?: string }

/**
 * Renders both parts from one line list so the text and HTML bodies cannot
 * drift apart and say different things to the same reader.
 */
function render(lines: Line[]): { text: string; html: string } {
  const textParts: string[] = []
  const htmlParts: string[] = []

  for (const line of lines) {
    switch (line.kind) {
      case 'heading':
        textParts.push(`${line.text}\n${'-'.repeat(line.text.length)}`)
        htmlParts.push(`<h2>${escapeHtml(line.text)}</h2>`)
        break
      case 'paragraph':
        textParts.push(line.text)
        htmlParts.push(`<p>${escapeHtml(line.text)}</p>`)
        break
      case 'option':
        textParts.push(line.text)
        htmlParts.push(`<h3>${escapeHtml(line.text)}</h3>`)
        break
      case 'point': {
        const suffix = line.href ? `\n    Source: ${line.href}` : ''
        textParts.push(`  - ${line.text}${suffix}`)
        const link = line.href
          ? ` <a href="${escapeHtml(line.href)}">${escapeHtml(line.href)}</a>`
          : ''
        htmlParts.push(`<p style="margin-left:1em">${escapeHtml(line.text)}${link}</p>`)
        break
      }
    }
  }

  return { text: textParts.join('\n\n'), html: htmlParts.join('\n') }
}

/**
 * Turns one stored session into the message a visitor asked to be sent.
 *
 * The per-criterion loop is where the publication gate is honoured: a matched
 * criterion whose claim is missing from `publishableEvidence` contributes a
 * withheld note (naming the factor, never the claim) and counts against
 * coverage, so a summary assembled from a record that has since changed
 * reports lower confidence rather than looking as authoritative as one
 * assembled from a record that has not.
 */
export function buildRecommendationSummary(input: SummaryInput): SummaryEmail {
  const citedClaimIds: string[] = []
  const withheldClaimIds: string[] = []
  /** Criterion keys the visitor answered, and whether any option could cite one. */
  const answeredKeys = new Set<string>()
  const evidencedKeys = new Set<string>()

  const optionLines: Line[] = []
  const limitations: string[] = []

  for (const option of input.result.options) {
    optionLines.push({
      kind: 'option',
      text: `${option.platformName} — ${Math.round(option.score * 100)}% match on the factors you rated`,
    })

    for (const entry of option.criteria) {
      answeredKeys.add(entry.key)

      if (!entry.matched) {
        limitations.push(`${option.platformName} — ${entry.label}: ${entry.reason}`)
        continue
      }

      const current = input.publishableEvidence.get(entry.claimId)
      if (!current) {
        // The claim behind this factor is no longer publishable. Its statement
        // is not repeated here in any form — not even paraphrased — because a
        // withdrawn or expired claim is exactly what this business promises
        // never to restate.
        withheldClaimIds.push(entry.claimId)
        limitations.push(
          `${option.platformName} — ${entry.label}: the verified claim behind this factor has ` +
            `changed, expired, or been withdrawn since your session, so it is withheld here.`,
        )
        continue
      }

      evidencedKeys.add(entry.key)
      citedClaimIds.push(current.claimId)
      optionLines.push({
        kind: 'point',
        text: `${entry.label}: ${current.statement} (verified ${isoDay(current.verifiedAt)})`,
        href: current.sourceUrl,
      })
    }
  }

  const coverage =
    answeredKeys.size === 0 ? 0 : evidencedKeys.size / answeredKeys.size
  const confidence = confidenceFor(coverage)

  const lines: Line[] = [
    {
      kind: 'paragraph',
      text:
        `This is the shortlist you were shown on PersonalAgents.com, rebuilt from the answers ` +
        `you gave on ${isoDay(input.sessionCreatedAt)} and scored by rubric ${input.rubricVersion}. ` +
        `Nothing has been re-scored and nothing has been added.`,
    },
  ]

  if (input.result.options.length === 0) {
    lines.push({
      kind: 'paragraph',
      text:
        'No platform in the verified research record had enough approved evidence to answer ' +
        'what you asked about, so the finder returned nothing rather than guessing. That is a ' +
        'real answer, not a failure to produce one.',
    })
  } else {
    lines.push({ kind: 'heading', text: 'Your shortlist' })
    lines.push(...optionLines)
  }

  lines.push({ kind: 'heading', text: 'What this does not tell you' })
  if (limitations.length === 0) {
    lines.push({
      kind: 'paragraph',
      text: 'Every factor you rated had an approved claim behind it at the time this was sent.',
    })
  } else {
    for (const limitation of limitations) {
      lines.push({ kind: 'point', text: limitation })
    }
  }

  lines.push({ kind: 'heading', text: 'How confident this is' })
  lines.push({
    kind: 'paragraph',
    text:
      `Confidence: ${confidence}. This is not a judgement — it is the share of the factors you ` +
      `rated that still had an approved, unexpired claim behind them when this was sent ` +
      `(${evidencedKeys.size} of ${answeredKeys.size}). At or above ` +
      `${SUMMARY_CONFIDENCE_THRESHOLDS.high} it reads as high, at or above ` +
      `${SUMMARY_CONFIDENCE_THRESHOLDS.moderate} as moderate, above zero as limited, and at ` +
      `zero as none.`,
  })
  lines.push({
    kind: 'paragraph',
    text:
      `Every statement above is quoted from a claim a human reviewer approved, with the date it ` +
      `was verified and a link to the source it was taken from. Nothing here was written by a ` +
      `model, and no claim is included that is not currently published on the site. Session ` +
      `${input.sessionId}, prepared ${isoDay(input.generatedAt)}.`,
  })

  const { text, html } = render(lines)

  return {
    subject: 'Your PersonalAgents.com shortlist',
    text,
    html,
    confidence,
    coverage,
    citedClaimIds,
    withheldClaimIds,
  }
}
