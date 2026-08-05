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
