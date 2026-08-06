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
import type { IntakeOutcome } from '@/lib/research/intake'
import {
  UploadError,
  finalizeReportUpload,
  reserveReportUpload,
} from '@/lib/research/upload'
import {
  ProcessingError,
  ingestResearchResult,
  prepareNextReportPacket,
} from '@/lib/research/processing'
import { maxReportBytes } from '@/lib/env'

import type { MessageTone } from '../actions'

export type ActionState = { ok: boolean; message: string; tone?: MessageTone }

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

/**
 * What actually happened to the operator's bytes, said by disposition.
 *
 * Branching on `outcome.duplicate` — which is what both intake paths used to do
 * — conflates two different events, because intake sets it for `duplicate` AND
 * for `in_flight`. Those are not the same thing: `duplicate` means these exact
 * bytes were already on file, and `in_flight` means the bytes were DIFFERENT and
 * were discarded because the run still has work outstanding. Telling an operator
 * their new report was a byte-identical duplicate when it was not is a false
 * statement about their own submission.
 *
 * `quarantine` was worse: it fell through to the success message and reported a
 * job as queued when intake had inserted that job already cancelled and held the
 * report for identity review.
 *
 * `identityWarnings` and `quarantineReason` carry intake's own explanation, so
 * they are surfaced rather than dropped.
 */
function intakeMessage(
  outcome: IntakeOutcome,
  context: { verified?: string },
): ActionState {
  const warnings = outcome.identityWarnings.length
    ? `\n\n${outcome.identityWarnings.join('\n')}`
    : ''
  const report = outcome.reportId.slice(0, 8)
  const job = outcome.jobId.slice(0, 8)

  switch (outcome.disposition) {
    case 'duplicate':
      return {
        ok: true,
        message:
          'These exact bytes were already on file for this run, so nothing was written ' +
          `again. The existing import is report ${report}… on job ${job}….${warnings}`,
      }

    case 'in_flight':
      return {
        ok: true,
        // The request succeeded and the operator's report did not land, so this
        // is neither green nor red. Rendering it as success made the colour say
        // the opposite of the sentence — the same defect in the palette that the
        // wording below was rewritten to fix, and the same one the reservation
        // now refuses to record as 'finalized'.
        tone: 'warning',
        message:
          'Not recorded, and NOT because it duplicated anything: this run still has ' +
          `work outstanding on job ${job}… (report ${report}…), so a second job was not ` +
          'queued. These bytes were discarded. Finish or cancel that job, then submit ' +
          `this report again if it should replace the one on file.${warnings}`,
      }

    case 'quarantine':
      return {
        ok: true,
        // Held, not queued — nothing will process this until a person resolves
        // whose bytes these are. Same reason as above: not a failure, not a
        // success.
        tone: 'warning',
        message:
          `Held for identity review as report ${report}… — NOT queued. Job ${job}… was ` +
          'created already cancelled, and nothing will process this report until someone ' +
          'resolves whose bytes these are.' +
          (outcome.quarantineReason ? `\n\nReason: ${outcome.quarantineReason}` : '') +
          warnings,
      }

    default: {
      const truncation = outcome.completenessMarkerPresent
        ? ''
        : ' The report is missing its terminal completeness marker, which usually means ' +
          'it was cut off — check it before processing.'
      const replaced = outcome.supersededReportId
        ? ` It supersedes report ${outcome.supersededReportId.slice(0, 8)}….`
        : ''
      return {
        ok: true,
        message:
          (context.verified ?? '') +
          `Stored (sha256 ${outcome.contentSha256.slice(0, 12)}…) with ` +
          `${outcome.citationCount} citation(s) and queued as job ${job}….${replaced} ` +
          'Nothing is verified and nothing is public: no claim exists yet.' +
          truncation +
          warnings,
      }
    }
  }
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
            'a submission that travels through the request body. Use the direct-to-' +
            'storage upload below, which sends the file straight to private storage ' +
            'instead of through this form.',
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

    return intakeMessage(outcome, {})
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
// Direct-to-storage intake (SPEC.md §8.3)
// ---------------------------------------------------------------------------

/**
 * What the browser gets back when an upload is authorised.
 *
 * What the signed URL necessarily discloses, stated exactly, because an earlier
 * version of this comment claimed the opposite: a SigV4 presigned URL is
 * addressed to the bucket, so it carries the bucket name and the account-scoped
 * endpoint host, and its `X-Amz-Credential` parameter carries the R2 access key
 * id. Those are non-secret identifiers and they cannot be withheld — a URL
 * without them is not a URL. What it does NOT carry is the secret access key:
 * only a derived signature, scoped to one key, one size, and a few minutes.
 *
 * The consequence for callers: this value is a short-lived credential, so it is
 * never logged, never persisted, and never sent anywhere but the response to the
 * authenticated operator who asked for it.
 */
export type ReserveState =
  | {
      ok: true
      reservationId: string
      url: string
      requiredHeaders: Record<string, string>
      /**
       * When the signed URL stops working — the deadline for the BYTES.
       *
       * Two fields, because there are two deadlines and one value cannot state
       * both. Until an independent review found it, these coincided, and a
       * transfer that used its whole window arrived at finalize with the
       * reservation already dead.
       */
      uploadExpiresAt: string
      /** When the reservation stops being claimable — the deadline for FINALIZING. */
      finalizeExpiresAt: string
    }
  | { ok: false; message: string }

function uploadMessage(error: UploadError): string {
  const detail = error.detail?.length ? `\n${error.detail.join('\n')}` : ''
  return `${error.message}${detail}`
}

/**
 * Authorises one upload of one file, and writes down what it is first.
 *
 * A server action is a POST endpoint, so authorisation is checked here rather
 * than inherited from the page that rendered the uploader — and it is checked
 * before anything is parsed, because the thing being handed out is a credential
 * that can write to the evidence bucket.
 *
 * Everything the report will be recorded as is taken from this call and stored
 * on the reservation. `finalizeReportUploadAction` accepts none of it again.
 */
export async function reserveReportUploadAction(form: FormData): Promise<ReserveState> {
  try {
    const operator = await requireOperator()

    const outcome = await reserveReportUpload({
      platformId: z.string().uuid().parse(form.get('platformId')),
      researchRunId: z.string().uuid().parse(form.get('researchRunId')),
      promptVersion: z.string().min(1).max(80).parse(form.get('promptVersion')),
      reportDate: z.string().min(1).max(10).parse(form.get('reportDate')),
      mode: z.enum(['hermes_job', 'manual']).parse(form.get('mode')),
      declaredContentType: z.string().min(1).max(200).parse(form.get('contentType')),
      byteSize: z.coerce.number().int().positive().parse(form.get('byteSize')),
      declaredSha256: z.string().min(1).max(200).parse(form.get('sha256')),
      originalFilename: optionalString(form, 'filename'),
      referenceUrl: optionalString(form, 'referenceUrl'),
      operatorCitationUrls: splitUrls(optionalString(form, 'citationUrls') ?? ''),
      notes: optionalString(form, 'notes'),
      complete: form.get('complete') === 'on',
      replacePrevious: form.get('replacePrevious') === 'on',
      actorId: operator.id,
      actorEmail: operator.email,
    })

    return {
      ok: true,
      reservationId: outcome.reservationId,
      url: outcome.url,
      requiredHeaders: outcome.requiredHeaders,
      uploadExpiresAt: outcome.uploadExpiresAt.toISOString(),
      finalizeExpiresAt: outcome.finalizeExpiresAt.toISOString(),
    }
  } catch (error) {
    console.error('[admin research reserve]', error)

    if (error instanceof UploadError) {
      return { ok: false, message: uploadMessage(error) }
    }
    if (error instanceof z.ZodError) {
      return {
        ok: false,
        message: `The upload was not authorised:\n${error.issues
          .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
          .join('\n')}`,
      }
    }
    return { ok: false, message: 'The upload was not authorised.' }
  }
}

/**
 * Takes a reservation id and nothing else.
 *
 * Deliberately: every other fact about the report was written down before the
 * URL was signed. If this action accepted a platform, a digest, or a size, the
 * client that just finished writing to the bucket would get to say what its
 * bytes were — which is the whole thing the reservation exists to prevent.
 */
export async function finalizeReportUploadAction(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  try {
    const operator = await requireOperator()
    const reservationId = UUID.parse(form.get('reservationId'))

    const outcome = await finalizeReportUpload({
      reservationId,
      actorId: operator.id,
      actorEmail: operator.email,
    })

    revalidatePath('/admin/')

    return intakeMessage(outcome, {
      verified:
        'Uploaded and verified: the stored object hashes to the digest that was declared ' +
        'before the upload was authorised. ',
    })
  } catch (error) {
    console.error('[admin research finalize]', error)

    if (error instanceof UploadError) {
      return { ok: false, message: uploadMessage(error) }
    }
    if (error instanceof IntakeError) {
      const detail = error.detail?.length ? `\n${error.detail.join('\n')}` : ''
      return { ok: false, message: `${error.message}${detail}` }
    }
    if (error instanceof z.ZodError) {
      return { ok: false, message: 'That is not a valid reservation.' }
    }
    return { ok: false, message: 'The upload was not recorded.' }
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
