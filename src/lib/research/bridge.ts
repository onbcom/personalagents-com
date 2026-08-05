/**
 * The Hermes bridge, minus the filesystem.
 *
 * There is no Hermes API. The PersonalAgents Hermes CEO profile is a separate
 * agent session that a person drives; it does not expose an endpoint this
 * codebase could call, and inventing one would violate
 * IMPLEMENTATION-AMENDMENT-2026-08-05.md whether or not it were metered. So the
 * `hermes_job` handoff is a pair of files: this side writes a packet, the Hermes
 * profile reads it and does the reasoning **outside this repository**, and this
 * side takes a structured result file back through the same ingestion path an
 * operator's paste box uses.
 *
 * This module is the part of that with no I/O in it — naming, versioning, and
 * the console summaries — so the rules that matter can be tested without a
 * database, a disk, or a worker.
 *
 * The summaries are the reason this file exists rather than the strings being
 * inlined in the script. A bridge that prints the packet it just wrote would put
 * the report text into a terminal, a shell history, and whatever captures CI
 * output — which is exactly the leak the private 0600 file is there to prevent.
 * Every summary below is built from scalars and counts, never from packet or
 * result content, and a test asserts that report text cannot appear in one.
 */
import type { IngestOutcome, PreparedPacket } from './processing'

/**
 * Printed by every bridge command, because the operator running it is the person
 * most likely to assume the tool does the thinking.
 */
export const BRIDGE_NOTICE =
  'This bridge moves files. It calls no model, opens no Claude or ChatGPT session, ' +
  'and does no reasoning: the PersonalAgents Hermes CEO profile supplies that ' +
  'externally, from the packet file, and returns a result file.'

/** Filenames are content-addressed and ordered, so two packets never collide. */
const PACKET_FILE = /^packet-(\d+)-[0-9a-f]{12}\.json$/

export interface PacketFileNames {
  version: number
  packetFile: string
  submissionFile: string
}

/**
 * Names the next packet file for a report.
 *
 * Versioned rather than overwritten for the same reason `job_inputs` is: a
 * result that looks wrong is only explainable against the packet that produced
 * it, and a re-preparation that clobbered the previous file would destroy the
 * only local copy of that. The digest is in the name so a file on disk can be
 * matched to the packet the database recorded without opening it.
 */
export function packetFileNames(args: {
  packetSha256: string
  existingNames: readonly string[]
}): PacketFileNames {
  const highest = args.existingNames.reduce((max, name) => {
    const match = PACKET_FILE.exec(name)
    if (!match) return max
    const version = Number.parseInt(match[1] as string, 10)
    return Number.isFinite(version) && version > max ? version : max
  }, 0)

  const version = highest + 1
  const short = args.packetSha256.slice(0, 12)

  return {
    version,
    packetFile: `packet-${version}-${short}.json`,
    submissionFile: `submission-${version}-${short}.json`,
  }
}

/**
 * What the operator is told a lease produced.
 *
 * Counts and identifiers only. Notably absent: the report text, the citation
 * URLs, the packet warnings' bodies (they name the URLs that failed capture),
 * and the storage key. The packet file has all of it; the terminal gets none.
 */
export function summarisePreparedPacket(
  prepared: PreparedPacket,
  files: { packetPath: string; submissionPath: string; version: number },
): string[] {
  const packet = prepared.packet
  const captured = packet.citations.filter(
    (citation) => citation.status === 'captured' || citation.status === 'already_captured',
  ).length

  return [
    `Leased report ${prepared.reportId} (job ${prepared.jobId}).`,
    `  platform:    ${packet.platform.slug}`,
    `  mode:        ${packet.processingMode}`,
    `  attempt:     ${packet.lease.attempt} of ${packet.lease.maxAttempts}`,
    `  lease until: ${packet.lease.expiresAt ?? 'not recorded'}`,
    `  packet:      ${packet.packetVersion} sha256 ${prepared.packetSha256}`,
    `  citations:   ${captured} of ${packet.citations.length} captured` +
      `${packet.citationsTruncated ? ' (list truncated)' : ''}`,
    `  warnings:    ${packet.warnings.length}` +
      `${packet.warnings.length > 0 ? ' — read them in the packet file' : ''}`,
    `  report text: ${packet.report.textChars} of ${packet.report.textCharsTotal} chars` +
      `${packet.report.textTruncated ? ' (truncated)' : ''}`,
    '',
    `Packet v${files.version} written to ${files.packetPath} (mode 0600).`,
    `Submission template written to ${files.submissionPath} (mode 0600).`,
    '',
    'Fill in the `result` object of the submission template — do not edit the',
    'envelope around it — and submit that file back. Nothing is approved or',
    'published by submitting it; a person reads every finding afterwards.',
  ]
}

/** What the operator is told an ingestion did. Outcome and counts, not payload. */
export function summariseIngestOutcome(outcome: IngestOutcome): string[] {
  const lines = [
    outcome.duplicate
      ? `Already submitted: this exact payload is result ${outcome.resultId} ` +
        `(v${outcome.version}). Nothing was written again.`
      : `Stored result ${outcome.resultId} (v${outcome.version}) for report ` +
        `${outcome.reportId}.`,
    `  outcome:    ${outcome.outcome}`,
    `  payload:    sha256 ${outcome.payloadSha256}`,
    `  warnings:   ${outcome.warnings.length}`,
    `  exceptions: ${outcome.exceptions.length}`,
  ]

  if (outcome.exceptions.length > 0) {
    lines.push('', 'Held for repair:')
    for (const exception of outcome.exceptions) lines.push(`  - ${exception}`)
  }

  lines.push(
    '',
    outcome.outcome === 'accepted'
      ? 'Nothing is approved and nothing is public. The findings are now a queue ' +
        'item a person owes a read, and each claim is approved one at a time.'
      : 'No claim was created. Prepare the packet again and redo the extraction ' +
        'against it.',
  )

  return lines
}
