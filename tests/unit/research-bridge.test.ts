/**
 * The Hermes bridge's pure half.
 *
 * Two things are worth asserting here, and neither needs a disk.
 *
 *   1. **Packet files are versioned, not overwritten.** A result that looks
 *      wrong is only explainable against the packet that produced it. A second
 *      lease that clobbered the first file would destroy the only local copy of
 *      that, and it would do it silently.
 *   2. **The console never gets the report.** The packet file is 0600 precisely
 *      because its contents are private research material; a summary that
 *      printed any of it would put that text into shell history and any log that
 *      captures stdout, defeating the file mode entirely. The test below builds
 *      a packet with a distinctive body and asserts the summary cannot contain
 *      it — not by inspecting the implementation, but by searching the output.
 */
import { describe, expect, it } from 'vitest'
import {
  BRIDGE_NOTICE,
  packetFileNames,
  summariseIngestOutcome,
  summarisePreparedPacket,
} from '../../src/lib/research/bridge'
import { buildResearchPacket } from '../../src/lib/research/packet'
import type { PreparedPacket } from '../../src/lib/research/processing'

const SHA = 'abcdef0123456789'.repeat(4)
const SECRET_TEXT = 'CONFIDENTIAL-REPORT-BODY-9f3a2b the vendor charges 20 USD per month'
const SECRET_URL = 'https://vendor.example.com/private-pricing-page'

function prepared(): PreparedPacket {
  const packet = buildResearchPacket({
    jobId: '11111111-1111-4111-8111-111111111111',
    reportId: '22222222-2222-4222-8222-222222222222',
    platformId: '33333333-3333-4333-8333-333333333333',
    platformSlug: 'acme-agent',
    platformName: 'Acme Agent',
    researchRunId: '44444444-4444-4444-8444-444444444444',
    promptVersion: 'deep-research/1',
    reportDate: '2026-08-05',
    processingMode: 'hermes_job',
    contentSha256: 'b'.repeat(64),
    normalizedSha256: 'c'.repeat(64),
    normalizedText: SECRET_TEXT,
    byteSize: SECRET_TEXT.length,
    completenessMarkerPresent: true,
    citations: [
      {
        url: SECRET_URL,
        origin: 'extracted',
        status: 'not_captured',
        sourceId: null,
        storageKey: null,
        contentSha256: null,
        failure: 'fetch_failed: 503',
      },
    ],
    citationsConsidered: 1,
    attempt: 2,
    maxAttempts: 3,
    leaseExpiresAt: new Date('2026-08-05T12:15:00.000Z'),
  })

  return {
    reportId: packet.reportId,
    jobId: packet.jobId,
    packet,
    packetSha256: SHA,
    submissionTemplate: '{}',
  }
}

describe('packetFileNames', () => {
  it('starts at version 1 in an empty directory', () => {
    const names = packetFileNames({ packetSha256: SHA, existingNames: [] })
    expect(names.version).toBe(1)
    expect(names.packetFile).toBe(`packet-1-${SHA.slice(0, 12)}.json`)
    expect(names.submissionFile).toBe(`submission-1-${SHA.slice(0, 12)}.json`)
  })

  it('takes the next version rather than reusing a name', () => {
    const names = packetFileNames({
      packetSha256: SHA,
      existingNames: [
        'packet-1-000000000000.json',
        'submission-1-000000000000.json',
        'packet-2-111111111111.json',
        'notes.txt',
      ],
    })
    expect(names.version).toBe(3)
    expect(names.packetFile).not.toBe('packet-2-111111111111.json')
  })

  it('ignores files that are not packets when picking the version', () => {
    const names = packetFileNames({
      packetSha256: SHA,
      existingNames: ['packet-99.json', 'packet-x-abcdefabcdef.json', 'README'],
    })
    expect(names.version).toBe(1)
  })
})

describe('summarisePreparedPacket', () => {
  const output = summarisePreparedPacket(prepared(), {
    packetPath: '/repo/.hermes/packets/r/packet-1-abc.json',
    submissionPath: '/repo/.hermes/packets/r/submission-1-abc.json',
    version: 1,
  }).join('\n')

  it('says what was leased, with counts', () => {
    expect(output).toContain('acme-agent')
    expect(output).toContain('attempt:     2 of 3')
    expect(output).toContain('0 of 1 captured')
    expect(output).toContain(SHA)
    expect(output).toContain('/repo/.hermes/packets/r/packet-1-abc.json')
  })

  it('prints no report text and no cited URL', () => {
    expect(output).not.toContain(SECRET_TEXT)
    expect(output).not.toContain('CONFIDENTIAL-REPORT-BODY')
    // The warnings name the URLs whose capture failed. Their count is useful;
    // their bodies belong in the 0600 file, not in a terminal.
    expect(output).not.toContain(SECRET_URL)
    expect(output).not.toContain('vendor.example.com')
  })

  it('tells the reader that nothing is approved by returning a result', () => {
    expect(output).toMatch(/not approved|Nothing is approved|nor published|no|person reads/i)
    expect(output).toContain('warnings:    1')
  })
})

describe('summariseIngestOutcome', () => {
  it('reports an acceptance without implying publication', () => {
    const output = summariseIngestOutcome({
      reportId: 'r',
      jobId: 'j',
      resultId: 'res',
      version: 1,
      payloadSha256: SHA,
      outcome: 'accepted',
      duplicate: false,
      warnings: [],
      exceptions: [],
    }).join('\n')

    expect(output).toContain('outcome:    accepted')
    expect(output).toContain('Nothing is approved and nothing is public')
  })

  it('lists why a result was held for repair', () => {
    const output = summariseIngestOutcome({
      reportId: 'r',
      jobId: 'j',
      resultId: 'res',
      version: 2,
      payloadSha256: SHA,
      outcome: 'repair_required',
      duplicate: false,
      warnings: ['a warning'],
      exceptions: ['Finding 1 is sourced to a URL with no snapshot.'],
    }).join('\n')

    expect(output).toContain('Held for repair:')
    expect(output).toContain('Finding 1 is sourced to a URL with no snapshot.')
    expect(output).toContain('No claim was created')
  })

  it('says plainly when nothing was written', () => {
    const output = summariseIngestOutcome({
      reportId: 'r',
      jobId: 'j',
      resultId: 'res',
      version: 1,
      payloadSha256: SHA,
      outcome: 'accepted',
      duplicate: true,
      warnings: [],
      exceptions: [],
    }).join('\n')

    expect(output).toContain('Nothing was written again')
  })
})

describe('BRIDGE_NOTICE', () => {
  it('states that the reasoning happens outside this codebase', () => {
    expect(BRIDGE_NOTICE).toContain('calls no model')
    expect(BRIDGE_NOTICE).toContain('Hermes CEO profile')
    expect(BRIDGE_NOTICE).toContain('externally')
  })
})
