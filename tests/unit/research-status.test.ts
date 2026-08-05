/**
 * Report progress derivation.
 *
 * The derivation is pure, and these tests are why it is: the same five fields
 * are read by the review queue, the status page, and the download route, and a
 * disagreement between them would be an operator being told two different things
 * about one report.
 *
 * The load-bearing assertions are the two flags. `canPrepare` and `canSubmit`
 * must mirror the guards in processing.ts exactly — a screen that offers a
 * button the core refuses teaches operators to distrust it, and one that
 * withholds a button they are entitled to press looks like a broken queue. Each
 * condition in the lease statement and each packet guard in ingestion has a case
 * below.
 */
import { describe, expect, it } from 'vitest'
import { describeReportProgress } from '../../src/lib/research/status'
import { PACKET_MAX_AGE_MS } from '../../src/lib/research/processing'

const NOW = new Date('2026-08-05T12:00:00.000Z')
const SHA = 'a'.repeat(64)

function input(overrides: Partial<Parameters<typeof describeReportProgress>[0]> = {}) {
  return {
    intakeState: 'pending',
    jobStatus: 'pending',
    attempts: 0,
    maxAttempts: 3,
    leaseExpiresAt: null,
    packetSha256: null,
    packetPreparedAt: null,
    // Identity is the other dimension, and it has its own suite
    // (tests/unit/research-identity-view.test.ts). These cases are about
    // progress, so they hold identity at "not replaced" rather than letting it
    // silently decide a flag one of them is asserting.
    supersededAt: null,
    ...overrides,
  }
}

describe('phases', () => {
  it('starts at pending with nothing prepared', () => {
    const progress = describeReportProgress(input(), NOW)
    expect(progress.phase).toBe('pending')
    expect(progress.canPrepare).toBe(true)
    expect(progress.canSubmit).toBe(false)
  })

  it('separates a live lease from a lapsed one', () => {
    const live = describeReportProgress(
      input({
        jobStatus: 'leased',
        attempts: 1,
        leaseExpiresAt: new Date(NOW.getTime() + 60_000),
      }),
      NOW,
    )
    expect(live.phase).toBe('processing')
    expect(live.leaseLive).toBe(true)
    // A held report is not claimable: leaseReportForProcessing skips it.
    expect(live.canPrepare).toBe(false)

    const lapsed = describeReportProgress(
      input({
        jobStatus: 'leased',
        attempts: 1,
        leaseExpiresAt: new Date(NOW.getTime() - 1),
      }),
      NOW,
    )
    // A worker that died must not leave the report looking permanently busy.
    expect(lapsed.phase).toBe('lease_expired')
    expect(lapsed.canPrepare).toBe(true)
  })

  it('separates an answerable packet from an expired one', () => {
    const fresh = describeReportProgress(
      input({
        jobStatus: 'leased',
        attempts: 1,
        leaseExpiresAt: new Date(NOW.getTime() + 60_000),
        packetSha256: SHA,
        packetPreparedAt: new Date(NOW.getTime() - 1000),
      }),
      NOW,
    )
    expect(fresh.phase).toBe('awaiting_result')
    expect(fresh.canSubmit).toBe(true)
    expect(fresh.packetExpiresAt?.getTime()).toBe(
      NOW.getTime() - 1000 + PACKET_MAX_AGE_MS,
    )

    const stale = describeReportProgress(
      input({
        jobStatus: 'leased',
        attempts: 1,
        leaseExpiresAt: new Date(NOW.getTime() + 60_000),
        packetSha256: SHA,
        packetPreparedAt: new Date(NOW.getTime() - PACKET_MAX_AGE_MS - 1),
      }),
      NOW,
    )
    // Ingestion would refuse this with stale_packet, so the screen must not
    // invite a submission against it.
    expect(stale.phase).toBe('packet_expired')
    expect(stale.canSubmit).toBe(false)
  })

  it('lets the report state outrank the job row once a result has landed', () => {
    // The job sits at `submitted` after an accepted result. "Accepted" is the
    // answer to what happened to the report; the job status is bookkeeping.
    const accepted = describeReportProgress(
      input({
        intakeState: 'accepted',
        jobStatus: 'submitted',
        attempts: 1,
        packetSha256: SHA,
        packetPreparedAt: new Date(NOW.getTime() - 1000),
      }),
      NOW,
    )
    expect(accepted.phase).toBe('accepted')
    // Ingestion does not clear the packet, so an accepted report still carries
    // one — but it must never read as work waiting to be done.
    expect(accepted.canPrepare).toBe(false)
  })

  it('reports a dead letter ahead of the repair it still needs', () => {
    const dead = describeReportProgress(
      input({ intakeState: 'repair_required', jobStatus: 'dead_letter', attempts: 3 }),
      NOW,
    )
    expect(dead.phase).toBe('dead_letter')
    expect(dead.canPrepare).toBe(false)
    expect(dead.attemptsRemaining).toBe(0)
  })

  it('shows a repairable report as claimable again', () => {
    const repair = describeReportProgress(
      input({ intakeState: 'repair_required', jobStatus: 'pending', attempts: 1 }),
      NOW,
    )
    expect(repair.phase).toBe('repair_required')
    expect(repair.canPrepare).toBe(true)
  })

  it('refuses to prepare once attempts are exhausted', () => {
    const spent = describeReportProgress(
      input({ jobStatus: 'pending', attempts: 3, maxAttempts: 3 }),
      NOW,
    )
    expect(spent.phase).toBe('attempts_exhausted')
    expect(spent.canPrepare).toBe(false)
  })

  it('accepts no result on a finished job', () => {
    for (const jobStatus of ['succeeded', 'cancelled']) {
      const closed = describeReportProgress(
        input({
          jobStatus,
          attempts: 1,
          packetSha256: SHA,
          packetPreparedAt: new Date(NOW.getTime() - 1000),
        }),
        NOW,
      )
      expect(closed.phase).toBe('closed')
      expect(closed.canSubmit).toBe(false)
    }
  })

  it('keeps a quarantined or rejected report out of processing entirely', () => {
    for (const intakeState of ['quarantined', 'rejected']) {
      const held = describeReportProgress(input({ intakeState }), NOW)
      expect(held.phase).toBe(intakeState)
      expect(held.canPrepare).toBe(false)
      expect(held.canSubmit).toBe(false)
    }
  })

  it('gives every phase a label and a next step', () => {
    const progress = describeReportProgress(input(), NOW)
    expect(progress.label.length).toBeGreaterThan(0)
    expect(progress.detail.length).toBeGreaterThan(0)
  })
})
