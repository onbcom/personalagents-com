/**
 * What an operator is told about a report's identity, and what the telling may
 * contain.
 *
 * 0012 gave a report an identity — held, replaced, or current — and every
 * downstream verb already fails closed on it. None of that reached a screen, so
 * an operator could read "Result ingested" on a report that had been superseded
 * an hour earlier and had no way to find out. `describeReportIdentity` is the
 * one place that reads the identity columns and says what they mean.
 *
 * Two things are load-bearing here, and each has its own section below.
 *
 * The first is agreement with the core. `eligibleForProcessing` and
 * `eligibleForReview` restate the guards in processing.ts and review.ts, and
 * `canPrepare`/`canSubmit` now fold identity in. A screen that offers a button
 * the core refuses teaches operators to distrust it — which, on a screen whose
 * whole job is to say "this is blocked and here is why", would be worse than
 * showing nothing.
 *
 * The second is what the view model is allowed to carry. It is built from a row
 * that deliberately has no storage keys, no report text and no reference URL,
 * and these tests hold that line from the other side: whatever goes in, what
 * comes out is display-safe primitives, with digests abbreviated so a full
 * content hash never reaches a page.
 */
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  abbreviateDigest,
  abbreviateId,
  describeProcessingEligibility,
  describeReportIdentity,
  describeReportProgress,
} from '../../src/lib/research/status'

const NOW = new Date('2026-08-05T12:00:00.000Z')
const CONTENT_SHA = 'a1b2c3d4e5f6' + '0'.repeat(52)
const PACKET_SHA = 'f'.repeat(64)
const OTHER_REPORT = '99999999-9999-4999-8999-999999999999'
const RUN_ID = 'run-2026-08-05-voicegenie'

function identity(overrides: Partial<Parameters<typeof describeReportIdentity>[0]> = {}) {
  return describeReportIdentity({
    intakeState: 'pending',
    quarantineReason: null,
    identityWarnings: [],
    supersededByReportId: null,
    supersededAt: null,
    replacesReportId: null,
    researchRunId: RUN_ID,
    contentSha256: CONTENT_SHA,
    packetSha256: null,
    ...overrides,
  })
}

function progress(overrides: Partial<Parameters<typeof describeReportProgress>[0]> = {}) {
  return describeReportProgress(
    {
      intakeState: 'pending',
      jobStatus: 'pending',
      attempts: 0,
      maxAttempts: 3,
      leaseExpiresAt: null,
      packetSha256: null,
      packetPreparedAt: null,
      supersededAt: null,
      ...overrides,
    },
    NOW,
  )
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

describe('identity resolution', () => {
  it('calls an ordinary report current, and blocks nothing', () => {
    const view = identity()
    expect(view.resolution).toBe('current')
    expect(view.blocked).toBe(false)
    expect(view.blockedReason).toBeNull()
    expect(view.eligibleForProcessing).toBe(true)
    expect(view.eligibleForReview).toBe(true)
  })

  it('states the recorded reason a report is held', () => {
    const reason =
      'These exact bytes are already on file as report ' + OTHER_REPORT + ', under ' +
      'research run run-2026-07-01-other.'
    const view = identity({ intakeState: 'quarantined', quarantineReason: reason })

    expect(view.resolution).toBe('quarantined')
    expect(view.blocked).toBe(true)
    expect(view.blockedReason).toBe(reason)
    expect(view.quarantineReason).toBe(reason)
    expect(view.eligibleForProcessing).toBe(false)
    expect(view.eligibleForReview).toBe(false)
  })

  /**
   * The schema requires a reason whenever the state is 'quarantined'
   * (research_reports_quarantine_reason_present), so this is unreachable from
   * the application. It is asserted because the alternative — rendering an
   * empty hold — is the one failure that would look like a bug in the hold
   * rather than in the data, and an operator would go looking in the wrong
   * place.
   */
  it('still says a report is held when no reason survived', () => {
    const view = identity({ intakeState: 'quarantined', quarantineReason: null })
    expect(view.resolution).toBe('quarantined')
    expect(view.blocked).toBe(true)
    expect(view.blockedReason).toMatch(/no reason was recorded/i)
  })

  it('names the report that replaced this one, and when', () => {
    const at = new Date('2026-08-04T09:30:00.000Z')
    const view = identity({
      intakeState: 'accepted',
      supersededByReportId: OTHER_REPORT,
      supersededAt: at,
    })

    expect(view.resolution).toBe('superseded')
    expect(view.blocked).toBe(true)
    expect(view.blockedReason).toContain(abbreviateId(OTHER_REPORT))
    expect(view.blockedReason).toContain('2026-08-04')
    expect(view.supersededByReportId).toBe(OTHER_REPORT)
    expect(view.supersededAt).toEqual(at)
    expect(view.eligibleForProcessing).toBe(false)
    expect(view.eligibleForReview).toBe(false)
  })

  /**
   * An accepted report reads "Result ingested" in `describeReportProgress`, and
   * that stays true — a result really was ingested. Identity is the second
   * dimension, and it is the one that decides whether any of it may be used.
   */
  it('does not let an accepted phase hide a supersession', () => {
    const view = identity({
      intakeState: 'accepted',
      supersededByReportId: OTHER_REPORT,
      supersededAt: new Date('2026-08-04T09:30:00.000Z'),
    })
    expect(view.blocked).toBe(true)
    expect(view.label).toMatch(/replaced/i)
  })

  it('says a rejected report accepts nothing further', () => {
    const view = identity({ intakeState: 'rejected' })
    expect(view.resolution).toBe('rejected')
    expect(view.blocked).toBe(true)
    expect(view.blockedReason).toMatch(/rejected/i)
    expect(view.eligibleForProcessing).toBe(false)
    expect(view.eligibleForReview).toBe(false)
  })

  /**
   * Precedence follows the order the core asks the same questions in
   * (processing.ts: quarantined, then rejected, then superseded), so the
   * headline an operator reads is the one the refusal will cite. Nothing is
   * hidden by the ordering: the lineage pointers are surfaced whatever the
   * resolution, which is the next assertion.
   */
  it('reports a hold ahead of a replacement, and keeps both visible', () => {
    const view = identity({
      intakeState: 'quarantined',
      quarantineReason: 'Duplicate bytes.',
      supersededByReportId: OTHER_REPORT,
      supersededAt: new Date('2026-08-04T09:30:00.000Z'),
    })
    expect(view.resolution).toBe('quarantined')
    expect(view.supersededByReportId).toBe(OTHER_REPORT)
  })

  it('carries the replacement lineage in both directions', () => {
    const view = identity({ replacesReportId: OTHER_REPORT })
    expect(view.replacesReportId).toBe(OTHER_REPORT)
    // Replacing an earlier report is not itself a reason to block: this report
    // is the one that now advances.
    expect(view.resolution).toBe('current')
    expect(view.blocked).toBe(false)
  })

  it('keeps the warnings raised while resolving identity, in order', () => {
    const warnings = ['Replaces report ' + OTHER_REPORT + '.', 'Second note.']
    const view = identity({ replacesReportId: OTHER_REPORT, identityWarnings: warnings })
    expect(view.warnings).toEqual(warnings)
  })

  /**
   * A report in a state that permits leasing is not thereby eligible: an
   * accepted report is current and finished, and leaseReportForProcessing
   * accepts only 'pending' and 'repair_required'.
   */
  it('mirrors the lease predicate on intake state, not just on identity', () => {
    expect(identity({ intakeState: 'pending' }).eligibleForProcessing).toBe(true)
    expect(identity({ intakeState: 'repair_required' }).eligibleForProcessing).toBe(true)
    expect(identity({ intakeState: 'accepted' }).eligibleForProcessing).toBe(false)
    // Still reviewable: an accepted report is exactly what review reads.
    expect(identity({ intakeState: 'accepted' }).eligibleForReview).toBe(true)
  })

  it('gives every resolution a label and a next step', () => {
    const views = [
      identity(),
      identity({ intakeState: 'quarantined', quarantineReason: 'held' }),
      identity({ intakeState: 'rejected' }),
      identity({ supersededByReportId: OTHER_REPORT, supersededAt: NOW }),
    ]
    for (const view of views) {
      expect(view.label.length).toBeGreaterThan(0)
      expect(view.detail.length).toBeGreaterThan(0)
    }
  })
})

// ---------------------------------------------------------------------------
// Agreement with the core
// ---------------------------------------------------------------------------

describe('the buttons a blocked report is offered', () => {
  it('does not offer to prepare a superseded report', () => {
    // leaseReportForProcessing carries `AND rr.superseded_at IS NULL`. The row
    // is otherwise perfectly claimable, which is the point: nothing else on it
    // says no.
    const view = progress({ supersededAt: new Date('2026-08-04T09:30:00.000Z') })
    expect(view.canPrepare).toBe(false)
  })

  it.each(['quarantined', 'rejected'])(
    'does not offer to submit a result to a %s report',
    (intakeState) => {
      // ingestResearchResult refuses both by name before it looks at the packet.
      const view = progress({
        intakeState,
        jobStatus: 'leased',
        packetSha256: PACKET_SHA,
        packetPreparedAt: new Date(NOW.getTime() - 60_000),
      })
      expect(view.packetLive).toBe(true)
      expect(view.canSubmit).toBe(false)
    },
  )

  it('does not offer to submit a result to a superseded report', () => {
    const view = progress({
      jobStatus: 'leased',
      packetSha256: PACKET_SHA,
      packetPreparedAt: new Date(NOW.getTime() - 60_000),
      supersededAt: new Date('2026-08-04T09:30:00.000Z'),
    })
    expect(view.packetLive).toBe(true)
    expect(view.canSubmit).toBe(false)
  })

  it('still offers both to a report whose identity is not in question', () => {
    expect(progress().canPrepare).toBe(true)
    expect(
      progress({
        jobStatus: 'leased',
        packetSha256: PACKET_SHA,
        packetPreparedAt: new Date(NOW.getTime() - 60_000),
      }).canSubmit,
    ).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// What the screen says about extraction
// ---------------------------------------------------------------------------

/**
 * The eligibility lines, which are the two sentences an operator reads directly
 * under the header that says what phase the report is in.
 *
 * `eligibleForProcessing` covers the report-state half of the lease predicate
 * and nothing else, by design. The failure these tests exist to prevent is that
 * half being rendered as an answer to the whole question: a dead-lettered
 * report is still `pending`/`repair_required` and still current, so the
 * identity flag is true while the job will never be leased again — and the
 * screen would say the report may be processed one line under a header saying
 * it will not be retried.
 *
 * The rule asserted throughout: the preparation line says Yes when, and only
 * when, `canPrepare` says Yes. Anything else and the panel disagrees with the
 * control rendered from the same flag.
 */
function lines(
  identityOverrides: Partial<Parameters<typeof describeReportIdentity>[0]> = {},
  progressOverrides: Partial<Parameters<typeof describeReportProgress>[0]> = {},
) {
  const view = identity(identityOverrides)
  const state = progress(progressOverrides)
  return {
    identityView: view,
    progressView: state,
    ...describeProcessingEligibility(view, state),
  }
}

describe('what an operator is told about extraction', () => {
  it('does not tell an operator a dead-lettered report may be processed', () => {
    // The reviewer's reproduction, exactly: repair_required and current, so the
    // identity half says yes, with every attempt spent and the job dead.
    const view = lines(
      { intakeState: 'repair_required' },
      { intakeState: 'repair_required', jobStatus: 'dead_letter', attempts: 3, maxAttempts: 3 },
    )

    expect(view.progressView.phase).toBe('dead_letter')
    expect(view.identityView.eligibleForProcessing).toBe(true)
    expect(view.progressView.canPrepare).toBe(false)

    // The identity line may not be read as a promise that extraction happens.
    expect(view.identityAnswer).not.toMatch(/\byes\b/i)
    expect(view.preparable).toBe(false)
    expect(view.preparationAnswer).toMatch(/^No —/)
    expect(view.preparationAnswer).toMatch(/dead-lettered/i)
    expect(view.preparationAnswer).not.toMatch(/\byes\b/i)
  })

  // `repair_required` keeps its own phase — the report still needs repair, and
  // that outranks the attempt count in the header — so the exhausted attempts
  // are visible only in these lines. That is the case the wording has to carry.
  it.each([
    ['pending', 'attempts_exhausted'],
    ['repair_required', 'repair_required'],
  ])(
    'does not tell an operator a %s report with no attempts left may be processed',
    (intakeState, phase) => {
      const view = lines(
        { intakeState },
        { intakeState, jobStatus: 'pending', attempts: 3, maxAttempts: 3 },
      )

      expect(view.progressView.phase).toBe(phase)
      expect(view.identityView.eligibleForProcessing).toBe(true)
      expect(view.progressView.canPrepare).toBe(false)
      expect(view.preparationAnswer).toBe('No — no attempts remain on this job.')
      expect(view.identityAnswer).not.toMatch(/\byes\b/i)
    },
  )

  it('says yes only when the job can actually be leased', () => {
    const view = lines({ intakeState: 'pending' }, { intakeState: 'pending' })
    expect(view.progressView.canPrepare).toBe(true)
    expect(view.preparable).toBe(true)
    expect(view.preparationAnswer).toMatch(/^Yes —/)
    expect(view.identityPermits).toBe(true)
    expect(view.identityAnswer).not.toMatch(/^No/)
  })

  /**
   * The point of splitting the two lines is that neither answer swallows the
   * other. A held report is refused on identity whatever the job says, and the
   * hold has to remain the reason given — an operator sent to look at attempts
   * on a quarantined report is looking in the wrong place.
   */
  it('keeps an identity hold as the stated reason, whatever the job is doing', () => {
    const held: Partial<Parameters<typeof describeReportIdentity>[0]>[] = [
      { intakeState: 'quarantined', quarantineReason: 'Duplicate bytes.' },
      { intakeState: 'rejected' },
      {
        intakeState: 'pending',
        supersededAt: new Date('2026-08-04T09:30:00.000Z'),
        supersededByReportId: OTHER_REPORT,
      },
    ]

    for (const overrides of held) {
      const view = lines(overrides, {
        intakeState: overrides.intakeState,
        supersededAt: overrides.supersededAt ?? null,
      })

      expect(view.identityPermits).toBe(false)
      expect(view.identityAnswer).toBe('No — nothing will be extracted from it.')
      expect(view.preparable).toBe(false)
      expect(view.preparationAnswer).toBe('No — its identity blocks it.')
    }
  })

  it('names the intake state, not a hold, when nothing is held', () => {
    // An accepted report is current — it is not blocked — but it is not in a
    // state a worker leases, and saying "its identity blocks it" would be false.
    const view = lines({ intakeState: 'accepted' }, { intakeState: 'accepted' })
    expect(view.identityView.blocked).toBe(false)
    expect(view.identityPermits).toBe(false)
    expect(view.preparationAnswer).toBe(
      'No — its intake state is not one a worker can lease.',
    )
  })

  it('says a live lease is what stops it, not the report', () => {
    const view = lines(
      { intakeState: 'pending' },
      {
        intakeState: 'pending',
        jobStatus: 'leased',
        leaseExpiresAt: new Date(NOW.getTime() + 60_000),
      },
    )
    expect(view.progressView.leaseLive).toBe(true)
    expect(view.preparationAnswer).toBe('No — a worker holds the lease.')
  })

  /**
   * The invariant, over every combination the two halves can be in: the
   * rendered line agrees with the flag the Prepare control is rendered from.
   * The defect this replaces passed every test in this file precisely because
   * no case varied the job half against the identity half.
   */
  it('never says yes to preparation when the core would refuse', () => {
    const intakeStates = ['pending', 'repair_required', 'accepted', 'quarantined', 'rejected']
    const jobStatuses = ['pending', 'leased', 'submitted', 'dead_letter', 'succeeded']

    for (const intakeState of intakeStates) {
      for (const jobStatus of jobStatuses) {
        for (const attempts of [0, 3]) {
          for (const supersededAt of [null, new Date('2026-08-04T09:30:00.000Z')]) {
            const view = lines(
              { intakeState, supersededAt },
              { intakeState, jobStatus, attempts, maxAttempts: 3, supersededAt },
            )
            const saysYes = /^Yes —/.test(view.preparationAnswer)
            expect(
              saysYes,
              `${intakeState}/${jobStatus}/${attempts} attempts/superseded=${supersededAt !== null}`,
            ).toBe(view.progressView.canPrepare)
            if (!view.progressView.canPrepare) {
              expect(view.preparationAnswer).not.toMatch(/\byes\b/i)
            }
          }
        }
      }
    }
  })
})

// ---------------------------------------------------------------------------
// What the view model may carry
// ---------------------------------------------------------------------------

describe('display safety', () => {
  it('abbreviates a digest and never emits the whole of one', () => {
    expect(abbreviateDigest(CONTENT_SHA)).toBe('a1b2c3d4e5f6…')
    expect(abbreviateDigest(CONTENT_SHA)).not.toContain(CONTENT_SHA)
    expect(abbreviateDigest(null)).toBeNull()
    // A short or empty value is passed through rather than padded into
    // something that looks like a digest it is not.
    expect(abbreviateDigest('abc')).toBe('abc')
    expect(abbreviateDigest('')).toBeNull()
  })

  it('abbreviates a report id to the prefix the screens already use', () => {
    expect(abbreviateId(OTHER_REPORT)).toBe('99999999…')
    expect(abbreviateId(null)).toBeNull()
  })

  it('puts no whole digest in the view model, whatever it was built from', () => {
    const view = identity({
      intakeState: 'accepted',
      packetSha256: PACKET_SHA,
      supersededByReportId: OTHER_REPORT,
      supersededAt: NOW,
      replacesReportId: OTHER_REPORT,
    })
    expect(view.contentDigestShort).toBe('a1b2c3d4e5f6…')
    expect(view.packetDigestShort).toBe('ffffffffffff…')

    const serialised = JSON.stringify(view)
    expect(serialised).not.toContain(CONTENT_SHA)
    expect(serialised).not.toContain(PACKET_SHA)
    expect(serialised).not.toMatch(/[0-9a-f]{64}/)
  })

  /**
   * The identity columns are the only ones this view model reads that a future
   * change could widen. Pinning the key set is what makes widening it a
   * deliberate act with a failing test attached, rather than a storage key
   * arriving on an operator screen because a row was spread into a component.
   */
  it('carries only the fields a screen was meant to show', () => {
    expect(Object.keys(identity()).sort()).toEqual(
      [
        'blocked',
        'blockedReason',
        'contentDigestShort',
        'detail',
        'eligibleForProcessing',
        'eligibleForReview',
        'label',
        'packetDigestShort',
        'quarantineReason',
        'replacesReportId',
        'researchRunId',
        'resolution',
        'supersededAt',
        'supersededByReportId',
        'warnings',
      ].sort(),
    )
  })

  it('carries no object it did not build itself', () => {
    const view = identity({
      supersededByReportId: OTHER_REPORT,
      supersededAt: NOW,
      identityWarnings: ['one'],
    })
    for (const [key, value] of Object.entries(view)) {
      const ok =
        value === null ||
        typeof value === 'string' ||
        typeof value === 'boolean' ||
        value instanceof Date ||
        (Array.isArray(value) && value.every((item) => typeof item === 'string'))
      expect(ok, `${key} is not a display-safe value`).toBe(true)
    }
  })

  /**
   * `quarantine_reason` and `identity_warnings` are operator-facing prose
   * written by intake, but they are TEXT and JSONB columns: nothing in the
   * schema stops a future write path from putting markup in one. React escapes
   * them, and this is the assertion that keeps it that way — the admin surface
   * has no dangerouslySetInnerHTML anywhere, so there is no route by which a
   * stored string becomes markup.
   */
  it('renders no raw HTML anywhere on the admin surface', () => {
    const root = join(process.cwd(), 'src/app/admin')
    const offenders: string[] = []

    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry)
        if (statSync(path).isDirectory()) {
          walk(path)
        } else if (/\.tsx?$/.test(entry)) {
          if (readFileSync(path, 'utf8').includes('dangerouslySetInnerHTML')) {
            offenders.push(path)
          }
        }
      }
    }

    walk(root)
    expect(offenders).toEqual([])
  })
})
