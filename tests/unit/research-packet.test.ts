/**
 * Job packet tests.
 *
 * The packet is what leaves this system for whoever does the extraction — the
 * Hermes CEO profile through the asynchronous handoff, or an operator working by
 * hand. Everything asserted here is about the two ways a packet can lie:
 *
 *   1. By being unbounded. A packet that carries a whole report inline is a
 *      packet that stops fitting somewhere, so the caps are tested by name and
 *      the truncation is required to be visible in the packet itself.
 *   2. By looking complete when it is not. A missing completeness marker, an
 *      uncaptured citation, and a dropped citation are all required to surface
 *      as warnings rather than as absence.
 *
 * These are pure functions: no database, no storage, no network.
 */
import { describe, expect, it } from 'vitest'
import {
  MAX_PACKET_CITATIONS,
  MAX_PACKET_TEXT_CHARS,
  RESEARCH_PACKET_VERSION,
  ResearchPacket,
  buildResearchPacket,
  packetDigest,
  type PacketCitation,
} from '../../src/lib/research/packet'
import { RESULT_SCHEMA_VERSION } from '../../src/lib/model-runtime/schemas'

const CAPTURED: PacketCitation = {
  url: 'https://example.com/pricing',
  origin: 'extracted',
  status: 'captured',
  sourceId: '44444444-4444-4444-8444-444444444444',
  storageKey: 'sources/2026/08/abc.html',
  contentSha256: 'a'.repeat(64),
  failure: null,
}

function baseArgs(overrides: Record<string, unknown> = {}) {
  return {
    jobId: '11111111-1111-4111-8111-111111111111',
    reportId: '22222222-2222-4222-8222-222222222222',
    platformId: '33333333-3333-4333-8333-333333333333',
    platformSlug: 'example-agent',
    platformName: 'Example Agent',
    researchRunId: '55555555-5555-4555-8555-555555555555',
    promptVersion: 'deep-research-platform/1',
    reportDate: '2026-08-05',
    processingMode: 'hermes_job' as const,
    contentSha256: 'b'.repeat(64),
    normalizedSha256: 'c'.repeat(64),
    normalizedText: 'The Pro plan costs 20 USD per month.',
    byteSize: 36,
    completenessMarkerPresent: true,
    citations: [CAPTURED],
    citationsConsidered: 1,
    attempt: 1,
    maxAttempts: 3,
    leaseExpiresAt: new Date('2026-08-05T18:45:00.000Z'),
    ...overrides,
  }
}

describe('the packet handed to whoever does the extraction', () => {
  it('names its own version and the result shape it expects back', () => {
    const packet = buildResearchPacket(baseArgs())

    expect(packet.packetVersion).toBe(RESEARCH_PACKET_VERSION)
    expect(packet.resultSchemaVersion).toBe(RESULT_SCHEMA_VERSION)
    expect(packet.returnTemplate).toContain(RESULT_SCHEMA_VERSION)
    expect(packet.returnTemplate).toContain('example-agent')
  })

  it('is a valid packet by its own schema, so a reader can parse rather than trust', () => {
    const packet = buildResearchPacket(baseArgs())

    expect(ResearchPacket.safeParse(packet).success).toBe(true)
  })

  it('carries the report identity a submitted result will be checked against', () => {
    const packet = buildResearchPacket(baseArgs())

    expect(packet.jobId).toBe('11111111-1111-4111-8111-111111111111')
    expect(packet.reportId).toBe('22222222-2222-4222-8222-222222222222')
    expect(packet.report.contentSha256).toBe('b'.repeat(64))
    expect(packet.report.normalizedSha256).toBe('c'.repeat(64))
    expect(packet.platform.slug).toBe('example-agent')
  })

  it('truncates an oversized report and says so, with honest counts', () => {
    const long = 'x'.repeat(MAX_PACKET_TEXT_CHARS + 500)
    const packet = buildResearchPacket(baseArgs({ normalizedText: long }))

    expect(packet.report.text).toHaveLength(MAX_PACKET_TEXT_CHARS)
    expect(packet.report.textTruncated).toBe(true)
    expect(packet.report.textChars).toBe(MAX_PACKET_TEXT_CHARS)
    expect(packet.report.textCharsTotal).toBe(MAX_PACKET_TEXT_CHARS + 500)
    // The warning has to state both numbers: a reader who only learns "this was
    // shortened" cannot tell whether they are missing a sentence or a chapter.
    expect(packet.warnings.join(' ')).toContain(String(MAX_PACKET_TEXT_CHARS + 500))
    expect(packet.warnings.join(' ')).toContain(String(MAX_PACKET_TEXT_CHARS))
  })

  it('leaves a report inside the cap exactly as it was', () => {
    const packet = buildResearchPacket(baseArgs())

    expect(packet.report.text).toBe('The Pro plan costs 20 USD per month.')
    expect(packet.report.textTruncated).toBe(false)
    expect(packet.warnings).toEqual([])
  })

  it('caps the citation list and reports what was left out rather than dropping it silently', () => {
    const many: PacketCitation[] = Array.from(
      { length: MAX_PACKET_CITATIONS + 7 },
      (_, i) => ({ ...CAPTURED, url: `https://example.com/page-${i}` }),
    )
    const packet = buildResearchPacket(
      baseArgs({ citations: many, citationsConsidered: many.length }),
    )

    expect(packet.citations).toHaveLength(MAX_PACKET_CITATIONS)
    expect(packet.citationsTruncated).toBe(true)
    expect(packet.citationsConsidered).toBe(MAX_PACKET_CITATIONS + 7)
    expect(packet.warnings.join(' ')).toContain(String(MAX_PACKET_CITATIONS + 7))
  })

  it('warns when the report is missing its completeness marker', () => {
    const packet = buildResearchPacket(
      baseArgs({ completenessMarkerPresent: false }),
    )

    expect(packet.report.completenessMarkerPresent).toBe(false)
    expect(packet.warnings.join(' ')).toMatch(/cut off|complete/i)
  })

  it('warns for every citation that has no captured snapshot behind it', () => {
    const packet = buildResearchPacket(
      baseArgs({
        citations: [
          CAPTURED,
          {
            ...CAPTURED,
            url: 'https://example.com/terms',
            status: 'not_captured',
            sourceId: null,
            storageKey: null,
            contentSha256: null,
            failure: 'fetch_failed: 503',
          },
        ],
        citationsConsidered: 2,
      }),
    )

    const warning = packet.warnings.join(' ')
    expect(warning).toContain('https://example.com/terms')
    expect(warning).toMatch(/not captured|no snapshot/i)
  })

  it('states the lease it was prepared under, so a stale packet is recognisable', () => {
    const packet = buildResearchPacket(baseArgs())

    expect(packet.lease.attempt).toBe(1)
    expect(packet.lease.maxAttempts).toBe(3)
    expect(packet.lease.expiresAt).toBe('2026-08-05T18:45:00.000Z')
  })

  it('tells the reader plainly that nothing it returns is published', () => {
    const packet = buildResearchPacket(baseArgs())

    expect(packet.instructions.join(' ')).toMatch(/nothing.*publish|not publish/i)
  })

  it('digests the data rather than the key order it happened to be built in', () => {
    const packet = buildResearchPacket(baseArgs())
    // Same data, every key inserted in the opposite order.
    const shuffled = Object.fromEntries(Object.entries(packet).reverse())

    expect(packetDigest(shuffled)).toBe(packetDigest(packet))
  })

  it('changes its digest when the report it describes changes', () => {
    const a = buildResearchPacket(baseArgs())
    const b = buildResearchPacket(baseArgs({ contentSha256: 'd'.repeat(64) }))

    expect(packetDigest(a)).not.toBe(packetDigest(b))
  })
})
