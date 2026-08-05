/**
 * The deterministic summary the finder emails.
 *
 * This module is pure and database-free, so every test here uses real code
 * with no mocks. What it exists to prove:
 *
 *   - Nothing is recomputed. Scores and per-criterion reasoning come from the
 *     session that was already stored; this builder cannot produce a ranking.
 *   - Nothing unpublished is printed. A claim that is no longer publishable at
 *     send time is named as a limitation, never quoted.
 *   - Every quoted claim carries the date it was verified and the source it
 *     came from, so a reader can check it.
 *   - Given identical input, the output is byte-identical — there is no wall
 *     clock, no locale, and no randomness inside it.
 */
import { describe, expect, it } from 'vitest'
import {
  SUMMARY_CONFIDENCE_THRESHOLDS,
  buildRecommendationSummary,
  type SummaryEvidence,
  type SummaryInput,
} from '../../src/lib/recommendation/summary-content'
import type { RecommendationResult } from '../../src/lib/recommendation/score'

const GENERATED_AT = new Date('2026-08-05T12:00:00.000Z')
const SESSION_CREATED_AT = new Date('2026-08-04T09:30:00.000Z')

const RESULT: RecommendationResult = {
  options: [
    {
      platformId: 'p-1',
      platformSlug: 'alpha-agent',
      platformName: 'Alpha Agent',
      score: 0.82,
      criteria: [
        {
          key: 'local_data_storage',
          label: 'Keeps data stored locally rather than in a vendor cloud',
          matched: true,
          claimId: 'claim-local',
          statement: 'Alpha Agent stores conversation data on the local device.',
          sourceUrl: 'https://alpha.example/docs/storage',
          rawScore: 1,
        },
        {
          key: 'monthly_cost',
          label: 'Lower monthly cost',
          matched: false,
          reason: 'We have no verified answer for "Lower monthly cost" yet.',
        },
      ],
    },
  ],
}

function evidence(entries: SummaryEvidence[]): ReadonlyMap<string, SummaryEvidence> {
  return new Map(entries.map((e) => [e.claimId, e]))
}

const CURRENT_EVIDENCE: SummaryEvidence[] = [
  {
    claimId: 'claim-local',
    statement: 'Alpha Agent stores conversation data on the local device.',
    sourceUrl: 'https://alpha.example/docs/storage',
    verifiedAt: new Date('2026-07-28T00:00:00.000Z'),
  },
]

function input(overrides: Partial<SummaryInput> = {}): SummaryInput {
  return {
    sessionId: '11111111-1111-4111-8111-111111111111',
    sessionCreatedAt: SESSION_CREATED_AT,
    rubricVersion: 'rubric-2026-08',
    result: RESULT,
    publishableEvidence: evidence(CURRENT_EVIDENCE),
    generatedAt: GENERATED_AT,
    ...overrides,
  }
}

describe('buildRecommendationSummary — what it may quote', () => {
  it('quotes a matched claim with its source and the date it was verified', () => {
    const summary = buildRecommendationSummary(input())

    expect(summary.text).toContain(
      'Alpha Agent stores conversation data on the local device.',
    )
    expect(summary.text).toContain('https://alpha.example/docs/storage')
    expect(summary.text).toContain('verified 2026-07-28')
    expect(summary.citedClaimIds).toEqual(['claim-local'])
  })

  it('never quotes a claim that is no longer publishable, and names it as a limitation', () => {
    const summary = buildRecommendationSummary(
      input({ publishableEvidence: evidence([]) }),
    )

    expect(summary.text).not.toContain(
      'Alpha Agent stores conversation data on the local device.',
    )
    expect(summary.withheldClaimIds).toEqual(['claim-local'])
    expect(summary.text).toContain(
      'Keeps data stored locally rather than in a vendor cloud',
    )
    expect(summary.text.toLowerCase()).toContain('withheld')
  })

  it('quotes the currently approved wording rather than the wording stored in the session', () => {
    const summary = buildRecommendationSummary(
      input({
        publishableEvidence: evidence([
          {
            claimId: 'claim-local',
            statement: 'Alpha Agent stores conversation data locally by default.',
            sourceUrl: 'https://alpha.example/docs/storage-v2',
            verifiedAt: new Date('2026-08-01T00:00:00.000Z'),
          },
        ]),
      }),
    )

    expect(summary.text).toContain(
      'Alpha Agent stores conversation data locally by default.',
    )
    expect(summary.text).not.toContain(
      'Alpha Agent stores conversation data on the local device.',
    )
    expect(summary.text).toContain('https://alpha.example/docs/storage-v2')
  })

  it('carries the stored score rather than deriving a new one', () => {
    const summary = buildRecommendationSummary(input())
    expect(summary.text).toContain('82%')
  })
})

describe('buildRecommendationSummary — limitations', () => {
  it('lists a criterion that had no verified answer, using the stored reason', () => {
    const summary = buildRecommendationSummary(input())
    expect(summary.text).toContain(
      'We have no verified answer for "Lower monthly cost" yet.',
    )
  })

  it('says plainly that nothing fit when the stored result had no options', () => {
    const summary = buildRecommendationSummary(
      input({ result: { options: [] }, publishableEvidence: evidence([]) }),
    )

    expect(summary.confidence).toBe('none')
    expect(summary.text).toContain('No platform')
    expect(summary.citedClaimIds).toEqual([])
  })
})

describe('buildRecommendationSummary — confidence', () => {
  it('is derived from how many answered factors could still be evidenced', () => {
    // One of two answered factors is citable: 0.5 coverage.
    const summary = buildRecommendationSummary(input())
    expect(summary.coverage).toBe(0.5)
    expect(summary.confidence).toBe('moderate')
  })

  it('drops to limited when most answered factors cannot be evidenced', () => {
    const thin: RecommendationResult = {
      options: [
        {
          ...RESULT.options[0]!,
          criteria: [
            RESULT.options[0]!.criteria[0]!,
            RESULT.options[0]!.criteria[1]!,
            {
              key: 'support_tier',
              label: 'Level of vendor support included',
              matched: false,
              reason: 'We have no verified answer for "Level of vendor support included" yet.',
            },
            {
              key: 'integration_breadth',
              label: 'Number of supported integrations',
              matched: false,
              reason: 'We have no verified answer for "Number of supported integrations" yet.',
            },
          ],
        },
      ],
    }

    const summary = buildRecommendationSummary(input({ result: thin }))
    expect(summary.confidence).toBe('limited')
  })

  it('states the thresholds it used, so the label can be checked', () => {
    const summary = buildRecommendationSummary(input())
    expect(summary.text).toContain(String(SUMMARY_CONFIDENCE_THRESHOLDS.high))
    expect(summary.text).toContain(String(SUMMARY_CONFIDENCE_THRESHOLDS.moderate))
  })
})

describe('buildRecommendationSummary — determinism and safety', () => {
  it('returns byte-identical output for identical input', () => {
    const a = buildRecommendationSummary(input())
    const b = buildRecommendationSummary(input())

    expect(a.subject).toBe(b.subject)
    expect(a.text).toBe(b.text)
    expect(a.html).toBe(b.html)
  })

  it('escapes claim text and source URLs in the HTML part', () => {
    const summary = buildRecommendationSummary(
      input({
        publishableEvidence: evidence([
          {
            claimId: 'claim-local',
            statement: 'Stores data <script>alert(1)</script> locally.',
            sourceUrl: 'https://alpha.example/docs?a=1&b=2',
            verifiedAt: new Date('2026-07-28T00:00:00.000Z'),
          },
        ]),
      }),
    )

    expect(summary.html).not.toContain('<script>')
    expect(summary.html).toContain('&lt;script&gt;')
    expect(summary.html).toContain('a=1&amp;b=2')
  })

  it('records which session and rubric version produced it', () => {
    const summary = buildRecommendationSummary(input())
    expect(summary.text).toContain('rubric-2026-08')
    expect(summary.text).toContain('2026-08-04')
  })
})
