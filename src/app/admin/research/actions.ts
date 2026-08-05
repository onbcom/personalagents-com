'use server'

/**
 * Deep Research intake action.
 *
 * The same three rules as `src/app/admin/actions.ts` hold: authorisation is
 * checked here rather than relying on the page that rendered the form, FormData
 * is parsed as untrusted input, and the operator gets a message they can act on.
 *
 * This file does the FormData-shaped work only — which field held the report,
 * how the citation box was split into lines — and hands everything else to
 * `intakeResearchReport`, which is where the evidence rules live and where they
 * can be tested without a request.
 */
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { requireOperator } from '@/lib/session'
import { IntakeError, intakeResearchReport } from '@/lib/research/intake'
import {
  ProcessingError,
  ingestResearchResult,
  prepareNextReportPacket,
} from '@/lib/research/processing'
import { maxReportBytes } from '@/lib/env'

export type ActionState = { ok: boolean; message: string }

/** Extension → content type, for a file whose browser-reported type is unhelpful. */
const EXTENSION_TYPES: Readonly<Record<string, string>> = {
  md: 'text/markdown',
  markdown: 'text/markdown',
  html: 'text/html',
  htm: 'text/html',
  txt: 'text/plain',
}

function typeForFile(file: File): string {
  const declared = (file.type.split(';')[0] ?? '').trim().toLowerCase()
  // Browsers report .md as application/octet-stream (or nothing at all) often
  // enough that trusting the header alone would refuse the preferred format.
  // The extension is only ever used to pick a candidate from a fixed table; the
  // bytes are still validated downstream.
  if (declared && declared !== 'application/octet-stream') return declared
  const extension = (file.name.split('.').pop() ?? '').toLowerCase()
  return EXTENSION_TYPES[extension] ?? declared ?? ''
}

/** Splits the citation box on newlines and commas, dropping blanks. */
function splitUrls(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((line) => line.trim())
    .filter(Boolean)
}

function optionalString(form: FormData, field: string): string | null {
  const value = form.get(field)
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export async function submitResearchReportAction(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  try {
    const operator = await requireOperator()

    const platformId = z.string().uuid().parse(form.get('platformId'))
    const researchRunId = z.string().uuid().parse(form.get('researchRunId'))
    const promptVersion = z.string().min(1).max(80).parse(form.get('promptVersion'))
    const reportDate = z.string().min(1).max(10).parse(form.get('reportDate'))
    const mode = z.enum(['hermes_job', 'manual']).parse(form.get('mode'))

    // A file wins over the textarea when both are present: the operator went out
    // of their way to attach it, and silently preferring the pasted text would
    // store something other than what they chose.
    const file = form.get('reportFile')
    const pasted = optionalString(form, 'reportText')

    let body: Buffer
    let declaredContentType: string
    let originalFilename: string | null

    if (file instanceof File && file.size > 0) {
      if (file.size > maxReportBytes()) {
        // Checked before the bytes are read into memory, so an oversized upload
        // is refused rather than buffered and then refused.
        return {
          ok: false,
          message:
            `That file is ${file.size} bytes, over the ${maxReportBytes()}-byte cap for ` +
            'a submission that travels through the request body. Direct-to-storage ' +
            'upload for large reports is not built yet — paste the report text, or ' +
            'split it.',
        }
      }
      body = Buffer.from(await file.arrayBuffer())
      declaredContentType = typeForFile(file)
      originalFilename = file.name || null
    } else if (pasted) {
      body = Buffer.from(pasted, 'utf8')
      // Pasted text is the Markdown the operator copied out of the report.
      declaredContentType = 'text/markdown'
      originalFilename = null
    } else {
      return {
        ok: false,
        message: 'Paste the report text or attach the exported file.',
      }
    }

    const outcome = await intakeResearchReport({
      platformId,
      researchRunId,
      promptVersion,
      reportDate,
      mode,
      declaredContentType,
      originalFilename,
      body,
      referenceUrl: optionalString(form, 'referenceUrl'),
      operatorCitationUrls: splitUrls(optionalString(form, 'citationUrls') ?? ''),
      notes: optionalString(form, 'notes'),
      complete: form.get('complete') === 'on',
      actorId: operator.id,
      actorEmail: operator.email,
    })

    revalidatePath('/admin/')

    if (outcome.duplicate) {
      return {
        ok: true,
        message:
          'This run had already submitted these exact bytes, so nothing was written ' +
          `again. The existing import is report ${outcome.reportId.slice(0, 8)}… on ` +
          `job ${outcome.jobId.slice(0, 8)}….`,
      }
    }

    const truncationWarning = outcome.completenessMarkerPresent
      ? ''
      : ' The report is missing its terminal completeness marker, which usually means ' +
        'it was cut off — check it before processing.'

    return {
      ok: true,
      message:
        `Stored (sha256 ${outcome.contentSha256.slice(0, 12)}…) with ` +
        `${outcome.citationCount} citation(s), and queued for ${mode} processing as job ` +
        `${outcome.jobId.slice(0, 8)}…. Nothing is verified and nothing is public: no ` +
        `claim exists yet.${truncationWarning}`,
    }
  } catch (error) {
    console.error('[admin research intake]', error)

    if (error instanceof IntakeError) {
      const detail = error.detail?.length ? `\n${error.detail.join('\n')}` : ''
      return { ok: false, message: `${error.message}${detail}` }
    }
    if (error instanceof z.ZodError) {
      return {
        ok: false,
        message: `The form was not valid:\n${error.issues
          .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
          .join('\n')}`,
      }
    }
    return { ok: false, message: 'The report was not stored.' }
  }
}

// ---------------------------------------------------------------------------
// Processing handoff
// ---------------------------------------------------------------------------

/**
 * Ceiling on a submitted result.
 *
 * A result is bounded JSON — 200 findings of 4 KB excerpts is the schema's own
 * worst case — so this is generous by an order of magnitude and still small
 * enough that a mis-selected file is refused before it is read into memory.
 */
const MAX_SUBMISSION_BYTES = 2 * 1024 * 1024

const UUID = z.string().uuid()

/** Turns a ProcessingError into something the operator can act on. */
function processingMessage(error: ProcessingError): string {
  const detail = error.detail?.length ? `\n${error.detail.join('\n')}` : ''
  return `${error.message}${detail}`
}

/**
 * Prepares (or re-prepares) the packet for one report.
 *
 * Authorisation is checked here rather than inherited from the page: a server
 * action is a POST endpoint, and the screen that rendered the button protects
 * nothing. The report id is passed through to `prepareNextReportPacket`, whose
 * lease statement is what actually decides whether this report is claimable —
 * this action deliberately does not pre-check that, because a check here and a
 * decision there is a race, and the lease is the one that must win.
 */
export async function prepareReportPacketAction(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  try {
    await requireOperator()
    const reportId = UUID.parse(form.get('reportId'))

    const prepared = await prepareNextReportPacket({ reportId })
    if (!prepared) {
      return {
        ok: false,
        message:
          'Nothing was prepared. This report is not currently claimable — it is ' +
          'held by a live lease, out of attempts, or in a state that does not want ' +
          'work. Reload for its current state.',
      }
    }

    revalidatePath('/admin/')

    const captured = prepared.packet.citations.filter(
      (citation) => citation.status === 'captured' || citation.status === 'already_captured',
    ).length

    return {
      ok: true,
      message:
        `Packet ${prepared.packetSha256.slice(0, 12)}… prepared (attempt ` +
        `${prepared.packet.lease.attempt} of ${prepared.packet.lease.maxAttempts}) with ` +
        `${captured} of ${prepared.packet.citations.length} citation(s) captured and ` +
        `${prepared.packet.warnings.length} warning(s). Nothing has been extracted, ` +
        'approved, or published.',
    }
  } catch (error) {
    console.error('[admin research prepare]', error)
    if (error instanceof ProcessingError) {
      return { ok: false, message: processingMessage(error) }
    }
    if (error instanceof z.ZodError) {
      return { ok: false, message: 'That is not a valid report id.' }
    }
    return { ok: false, message: 'The packet was not prepared.' }
  }
}

/**
 * Takes one structured result back.
 *
 * The whole submission envelope is required, not a bare `ResearchResult`. It
 * would be easy to accept a bare result and wrap it server-side with whatever
 * packet is currently outstanding — and that is precisely the bug the envelope
 * exists to prevent: a result extracted against packet A, submitted after packet
 * B replaced it, would be silently attributed to B and validated against
 * snapshots it was never produced from. So a bare result is refused, with the
 * instruction to use the template.
 *
 * Nothing here approves or publishes. `ingestResearchResult` writes every result
 * row with `accepted` at its false default; this action does not touch that
 * column, does not create a claim, and does not revalidate any public path.
 */
export async function submitResearchResultAction(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  try {
    const operator = await requireOperator()

    const file = form.get('submissionFile')
    const pasted = optionalString(form, 'submission')

    let raw: string
    if (file instanceof File && file.size > 0) {
      if (file.size > MAX_SUBMISSION_BYTES) {
        return {
          ok: false,
          message:
            `That file is ${file.size} bytes, over the ${MAX_SUBMISSION_BYTES}-byte cap ` +
            'for a submitted result. A result this large is not a result — check that ' +
            'you selected the submission file and not the packet.',
        }
      }
      raw = Buffer.from(await file.arrayBuffer()).toString('utf8')
    } else if (pasted) {
      raw = pasted
    } else {
      return { ok: false, message: 'Paste the completed submission, or attach the file.' }
    }

    let submission: unknown
    try {
      submission = JSON.parse(raw)
    } catch (error) {
      return {
        ok: false,
        message:
          'That is not valid JSON, so nothing was read from it: ' +
          `${error instanceof Error ? error.message : 'parse failed'}.`,
      }
    }

    // A bare result is a common and honest mistake; saying so beats a schema
    // dump about a missing `submissionVersion`.
    if (
      submission !== null &&
      typeof submission === 'object' &&
      !Array.isArray(submission) &&
      !('submissionVersion' in submission) &&
      'schemaVersion' in submission
    ) {
      return {
        ok: false,
        message:
          'This is a bare result, not a submission. It has to arrive inside the ' +
          'envelope from the template on this page, which names the packet it ' +
          'answers — without that, a result extracted against an older packet could ' +
          'not be told apart from one extracted against the current one.',
      }
    }

    const outcome = await ingestResearchResult({
      submission,
      submittedVia: 'manual',
      submittedBy: operator.email,
    })

    revalidatePath('/admin/')

    if (outcome.duplicate) {
      return {
        ok: true,
        message:
          'This exact payload had already been submitted, so nothing was written ' +
          `again. The existing result is ${outcome.resultId.slice(0, 8)}… ` +
          `(v${outcome.version}).`,
      }
    }

    if (outcome.outcome === 'repair_required') {
      return {
        ok: false,
        message:
          'The result was stored but could not be accepted, and the report is held ' +
          `for repair:\n${outcome.exceptions.join('\n')}`,
      }
    }

    const warnings = outcome.warnings.length
      ? `\n\nCarried warnings you must read before approving anything:\n${outcome.warnings.join('\n')}`
      : ''

    return {
      ok: true,
      message:
        `Stored result ${outcome.resultId.slice(0, 8)}… (v${outcome.version}, payload ` +
        `sha256 ${outcome.payloadSha256.slice(0, 12)}…). Nothing is approved and ` +
        'nothing is public: the findings are now a queue item a person owes a read, ' +
        `and each claim is approved one at a time.${warnings}`,
    }
  } catch (error) {
    console.error('[admin research result]', error)
    if (error instanceof ProcessingError) {
      return { ok: false, message: processingMessage(error) }
    }
    return { ok: false, message: 'The result was not stored.' }
  }
}
