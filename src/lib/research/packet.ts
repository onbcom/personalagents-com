/**
 * The job packet: what a report looks like to whoever has to extract claims
 * from it.
 *
 * A packet is built once a `claim_extraction` job has been leased, and it is
 * handed over asynchronously — written to `job_inputs`, which the Hermes CEO
 * profile can SELECT under its own database role (migrations/0005_roles.sql),
 * and rendered for an operator to copy. Nothing here calls Hermes, and nothing
 * here calls a model API: the packet is inert data that waits to be read.
 *
 * Two properties are load-bearing, and both are about a packet that lies.
 *
 *   1. **Bounded.** A report can be megabytes. A packet that inlines all of it
 *      is a packet that eventually fails to be stored, copied, or read, and it
 *      would fail at the worst moment — mid-handoff, on the largest report.
 *      So the text and the citation list are capped, and when a cap bites, the
 *      packet says so in its own fields. A truncated packet that looks whole is
 *      the failure this file exists to prevent.
 *   2. **Versioned.** `packetVersion` travels with the data and comes back on
 *      the submitted result, so a result produced against an older packet is
 *      recognisable rather than silently mixed in.
 *
 * The warnings are computed here rather than at the reader, because the reader
 * is sometimes a person under time pressure and sometimes a separate profile
 * that never sees this codebase. Neither should have to re-derive that a report
 * arrived truncated.
 */
import { z } from 'zod'
import { payloadDigest } from '../model-runtime/canonical'
import { RESULT_SCHEMA_VERSION } from '../model-runtime/schemas'
import { resultTemplate } from '../model-runtime/manual'

/** Bumped when the packet shape changes incompatibly. Stored with every packet. */
export const RESEARCH_PACKET_VERSION = 'research-packet/1'

/**
 * Caps. Chosen so a packet stays inside a JSONB row, a copy-paste, and a
 * reader's attention at the same time. A report over the text cap is not
 * refused — it is truncated and flagged, because a partial extraction a human
 * knows is partial beats no extraction at all.
 */
export const MAX_PACKET_TEXT_CHARS = 120_000
export const MAX_PACKET_CITATIONS = 60

/** What happened when we tried to put a snapshot behind one cited URL. */
export const PacketCitationStatus = z.enum([
  /** Snapshotted during this preparation. */
  'captured',
  /** A snapshot already existed; nothing was re-fetched. */
  'already_captured',
  /** Fetching or storing failed. `failure` says how. */
  'not_captured',
  /** Left uncaptured because this run hit its capture budget. */
  'skipped_over_limit',
])
export type PacketCitationStatus = z.infer<typeof PacketCitationStatus>

export const PacketCitation = z
  .object({
    url: z.string().min(1),
    origin: z.enum(['extracted', 'operator']),
    status: PacketCitationStatus,
    /** The `sources` row behind this URL, when there is one. */
    sourceId: z.string().nullable(),
    storageKey: z.string().nullable(),
    contentSha256: z.string().nullable(),
    failure: z.string().nullable(),
  })
  .strict()
export type PacketCitation = z.infer<typeof PacketCitation>

export const ResearchPacket = z
  .object({
    packetVersion: z.literal(RESEARCH_PACKET_VERSION),
    /** The shape a completed result must satisfy. Checked again on ingestion. */
    resultSchemaVersion: z.literal(RESULT_SCHEMA_VERSION),

    jobId: z.string().min(1),
    reportId: z.string().min(1),
    platform: z
      .object({
        id: z.string().min(1),
        slug: z.string().min(1),
        name: z.string().min(1),
      })
      .strict(),

    researchRunId: z.string().min(1),
    promptVersion: z.string().min(1),
    reportDate: z.string().min(1),
    processingMode: z.enum(['hermes_job', 'manual']),

    report: z
      .object({
        contentSha256: z.string().regex(/^[0-9a-f]{64}$/),
        normalizedSha256: z.string().regex(/^[0-9a-f]{64}$/),
        byteSize: z.number().int().nonnegative(),
        completenessMarkerPresent: z.boolean(),
        text: z.string(),
        textTruncated: z.boolean(),
        textChars: z.number().int().nonnegative(),
        textCharsTotal: z.number().int().nonnegative(),
      })
      .strict(),

    citations: z.array(PacketCitation).max(MAX_PACKET_CITATIONS),
    /** How many citations existed before the cap. Never smaller than `citations`. */
    citationsConsidered: z.number().int().nonnegative(),
    citationsTruncated: z.boolean(),

    lease: z
      .object({
        attempt: z.number().int().positive(),
        maxAttempts: z.number().int().positive(),
        expiresAt: z.string().nullable(),
      })
      .strict(),

    warnings: z.array(z.string()),
    instructions: z.array(z.string()),
    returnTemplate: z.string().min(1),
  })
  .strict()
export type ResearchPacket = z.infer<typeof ResearchPacket>

/**
 * The rules, stated in the packet rather than assumed of the reader.
 *
 * The last line is the one that matters most: a reader who believes their
 * output goes live behaves differently — more cautiously about omission, less
 * carefully about sourcing — than one who knows a human reads it first.
 */
function instructions(platformName: string): string[] {
  return [
    `Extract atomic, checkable facts about ${platformName} from the report text below.`,
    'Every finding must quote, verbatim, the sentence in a cited source that supports it. Do not paraphrase a number — copy it.',
    'A finding whose source URL is not in the citation list below cannot be verified against a stored snapshot and will be rejected.',
    'A question you cannot answer from a cited source belongs in `unanswered`. An unanswered question costs nothing; an unsourced answer wastes a review cycle.',
    'Return JSON of exactly the shape in `returnTemplate`, wrapped in the submission envelope you were given.',
    'Nothing you return is approved or published by returning it. A person reads every finding, and each claim is approved one at a time before any of it can reach a public page.',
  ]
}

export interface BuildPacketArgs {
  jobId: string
  reportId: string
  platformId: string
  platformSlug: string
  platformName: string
  researchRunId: string
  promptVersion: string
  reportDate: string
  processingMode: 'hermes_job' | 'manual'
  contentSha256: string
  normalizedSha256: string
  /** The normalized report text as retrieved from storage. Truncated here, not by the caller. */
  normalizedText: string
  byteSize: number
  completenessMarkerPresent: boolean
  citations: PacketCitation[]
  /** How many citations the report actually has, before this function's cap. */
  citationsConsidered: number
  attempt: number
  maxAttempts: number
  leaseExpiresAt: Date | null
}

/**
 * Assembles one packet.
 *
 * Pure: no database, no storage, no clock. Everything it needs was already
 * fetched by the caller, which is what makes the caps and the warnings testable
 * without infrastructure.
 */
export function buildResearchPacket(args: BuildPacketArgs): ResearchPacket {
  const textCharsTotal = args.normalizedText.length
  const textTruncated = textCharsTotal > MAX_PACKET_TEXT_CHARS
  const text = textTruncated
    ? args.normalizedText.slice(0, MAX_PACKET_TEXT_CHARS)
    : args.normalizedText

  const citationsTruncated = args.citations.length > MAX_PACKET_CITATIONS
  const citations = citationsTruncated
    ? args.citations.slice(0, MAX_PACKET_CITATIONS)
    : args.citations

  const warnings: string[] = []

  if (textTruncated) {
    warnings.push(
      `The report is ${textCharsTotal} characters and this packet carries the first ` +
        `${MAX_PACKET_TEXT_CHARS}. Facts after that point are not in front of you — ` +
        'leave their questions unanswered rather than inferring them.',
    )
  }

  if (citationsTruncated) {
    warnings.push(
      `The report cites ${args.citationsConsidered} URLs and this packet carries the ` +
        `first ${MAX_PACKET_CITATIONS}. A finding sourced to one of the omitted URLs ` +
        'cannot be accepted.',
    )
  }

  if (!args.completenessMarkerPresent) {
    warnings.push(
      'The report is missing its terminal completeness marker, which usually means it ' +
        'was cut off before it finished generating. Treat anything near the end as ' +
        'possibly incomplete.',
    )
  }

  for (const citation of citations) {
    if (citation.status === 'captured' || citation.status === 'already_captured') continue
    warnings.push(
      `No snapshot was stored for ${citation.url} (${citation.status}` +
        `${citation.failure ? `: ${citation.failure}` : ''}). A finding sourced to it ` +
        'cannot be accepted until the capture succeeds.',
    )
  }

  return ResearchPacket.parse({
    packetVersion: RESEARCH_PACKET_VERSION,
    resultSchemaVersion: RESULT_SCHEMA_VERSION,
    jobId: args.jobId,
    reportId: args.reportId,
    platform: {
      id: args.platformId,
      slug: args.platformSlug,
      name: args.platformName,
    },
    researchRunId: args.researchRunId,
    promptVersion: args.promptVersion,
    reportDate: args.reportDate,
    processingMode: args.processingMode,
    report: {
      contentSha256: args.contentSha256,
      normalizedSha256: args.normalizedSha256,
      byteSize: args.byteSize,
      completenessMarkerPresent: args.completenessMarkerPresent,
      text,
      textTruncated,
      textChars: text.length,
      textCharsTotal,
    },
    citations,
    citationsConsidered: Math.max(args.citationsConsidered, citations.length),
    citationsTruncated,
    lease: {
      attempt: args.attempt,
      maxAttempts: args.maxAttempts,
      expiresAt: args.leaseExpiresAt ? args.leaseExpiresAt.toISOString() : null,
    },
    warnings,
    instructions: instructions(args.platformName),
    returnTemplate: resultTemplate(args.platformSlug),
  })
}

/**
 * SHA-256 of the packet's canonical form.
 *
 * Shares `payloadDigest` with the result path deliberately: the same rule —
 * digest the data, not the key order it was built in — has to hold on both
 * sides of the handoff, or a packet and the result answering it cannot be tied
 * together.
 */
export function packetDigest(packet: unknown): string {
  return payloadDigest(packet)
}
