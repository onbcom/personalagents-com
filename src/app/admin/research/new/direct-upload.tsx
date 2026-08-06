'use client'

/**
 * The direct-to-private-storage uploader (SPEC.md §8.3).
 *
 * Unlike every other admin mutation, this one is not a plain `<form action>`:
 * the file has to be hashed in the browser and sent to the bucket before the
 * server is asked to record anything, which is three round trips that only
 * JavaScript can sequence. That is why the paste/attach form above it still
 * exists and still works without JavaScript — this component is the path for a
 * report too large to travel through a request body, not a replacement for it.
 *
 * What this component is trusted with, exactly: nothing. It is handed one
 * short-lived URL that can write one object of one size and one type, and the
 * digest it computes is a claim the server re-checks against the bytes actually
 * in the bucket. A tampered or buggy client cannot make a report say something
 * the operator did not reserve — it can only fail to finalize.
 */
import { useState } from 'react'
import type { ChangeEvent, FormEvent } from 'react'
import { finalizeReportUploadAction, reserveReportUploadAction } from '../actions'
import type { MessageTone } from '../../actions'

const TONE_CLASS: Record<MessageTone, string> = {
  success: 'text-kinetic-700',
  warning: 'text-amber-700',
  error: 'text-red-700',
}

/**
 * `Content-Length` is a forbidden header name: `fetch` silently drops any
 * attempt to set it, and the browser computes it from the body instead. The
 * signature still pins the length, so the upload is only valid at exactly the
 * reserved size — the header is filtered here rather than sent and ignored, so
 * that what the code says it does and what the request carries are the same.
 */
const BROWSER_SET_HEADERS = new Set(['content-length'])

type Phase = 'idle' | 'hashing' | 'reserving' | 'uploading' | 'finalizing' | 'done' | 'error'

const PHASE_LABEL: Record<Phase, string> = {
  idle: '',
  hashing: 'Reading and hashing the file…',
  reserving: 'Authorising the upload…',
  uploading: 'Uploading to private storage…',
  finalizing: 'Verifying the stored bytes and recording the report…',
  done: '',
  error: '',
}

/** Hex digest of the whole file, computed with the platform's own SHA-256. */
async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

const EXTENSION_TYPES: Readonly<Record<string, string>> = {
  md: 'text/markdown',
  markdown: 'text/markdown',
  html: 'text/html',
  htm: 'text/html',
  txt: 'text/plain',
}

/**
 * Mirrors `typeForFile` in ../actions.ts: browsers report `.md` as
 * `application/octet-stream` often enough that trusting the header alone would
 * refuse the preferred format. The server re-normalizes and re-checks this
 * against its own fixed table, so a wrong guess here is refused, not accepted.
 */
function typeForFile(file: File): string {
  const declared = (file.type.split(';')[0] ?? '').trim().toLowerCase()
  if (declared && declared !== 'application/octet-stream') return declared
  const extension = (file.name.split('.').pop() ?? '').toLowerCase()
  return EXTENSION_TYPES[extension] ?? declared ?? ''
}

const LABEL = 'block text-sm font-medium text-space-800'
const INPUT =
  'mt-1 w-full rounded-lg border border-space-300 bg-white px-3 py-2 text-sm text-space-900'

export function DirectUpload({
  platformId,
  researchRunId,
  promptVersion,
  defaultReportDate,
  defaultMode,
  maxBytes,
}: {
  platformId: string
  researchRunId: string
  promptVersion: string
  defaultReportDate: string
  defaultMode: string
  maxBytes: number
}) {
  const [phase, setPhase] = useState<Phase>('idle')
  const [message, setMessage] = useState('')
  const [tone, setTone] = useState<MessageTone>('error')
  const [file, setFile] = useState<File | null>(null)

  function onFileChange(event: ChangeEvent<HTMLInputElement>) {
    setFile(event.target.files?.[0] ?? null)
    setMessage('')
    setPhase('idle')
  }

  function fail(text: string) {
    setTone('error')
    setMessage(text)
    setPhase('error')
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)

    if (!file) {
      fail('Choose the exported report file first.')
      return
    }
    // Checked here only to save the operator a round trip; the server enforces
    // the same ceiling and is what actually decides.
    if (file.size > maxBytes) {
      fail(
        `That file is ${file.size} bytes, over the ${maxBytes}-byte cap. A Deep Research ` +
          'export this large is more likely the wrong file than a report.',
      )
      return
    }
    if (form.get('complete') !== 'on') {
      fail('Confirm the report is complete before uploading it.')
      return
    }

    try {
      setPhase('hashing')
      setMessage('')
      const bytes = await file.arrayBuffer()
      const sha256 = await sha256Hex(bytes)

      // --- Reserve. Everything the report will be recorded as is fixed here. -
      setPhase('reserving')
      form.set('platformId', platformId)
      form.set('researchRunId', researchRunId)
      form.set('promptVersion', promptVersion)
      form.set('contentType', typeForFile(file))
      form.set('byteSize', String(file.size))
      form.set('sha256', sha256)
      form.set('filename', file.name)
      // The file itself is deliberately not in this FormData: the whole point
      // of this path is that the bytes never travel through a request body.
      form.delete('reportFile')

      const reserved = await reserveReportUploadAction(form)
      if (!reserved.ok) {
        fail(reserved.message)
        return
      }

      // --- Upload straight to the bucket. ------------------------------------
      //
      // The URL and the reservation now have different deadlines, and this is
      // the one that governs the PUT. Checked before a byte is sent because a
      // transfer into a dead URL costs the operator the whole upload and leaves
      // a staging object the server cannot finalize and this application cannot
      // delete. The server does not need this check — it is the reserve step
      // that decides — but the operator does.
      const uploadDeadline = Date.parse(reserved.uploadExpiresAt)
      if (Number.isFinite(uploadDeadline) && Date.now() >= uploadDeadline) {
        fail(
          'The signed upload window closed before the transfer started, so nothing was ' +
            'sent. Nothing was recorded. Upload again — a fresh reservation is signed each ' +
            'time.',
        )
        return
      }

      setPhase('uploading')
      const headers: Record<string, string> = {}
      for (const [name, value] of Object.entries(reserved.requiredHeaders)) {
        if (BROWSER_SET_HEADERS.has(name.toLowerCase())) continue
        headers[name] = value
      }

      let response: Response
      try {
        response = await fetch(reserved.url, { method: 'PUT', headers, body: file })
      } catch (error) {
        fail(
          'The upload did not reach private storage: ' +
            `${error instanceof Error ? error.message : 'the request failed'}. ` +
            'Nothing was recorded. Try again — the reservation expires shortly.',
        )
        return
      }
      if (!response.ok) {
        // Deliberately not diagnosed. A 400 here can be an expired reservation,
        // a bucket CORS policy that does not permit this PUT, or a size that is
        // not the reserved one — and guessing one of those in the message sent
        // the last reviewer chasing the wrong cause. State the status and what
        // is certain: nothing was recorded.
        fail(
          `Private storage refused the upload (HTTP ${response.status}). Nothing was ` +
            'recorded, and nothing on the server changed. If this repeats, the bucket ' +
            'CORS policy or the reservation window is the place to look.',
        )
        return
      }

      // --- Finalize. The server reads the object back and proves it. ---------
      setPhase('finalizing')
      const finalizeForm = new FormData()
      finalizeForm.set('reservationId', reserved.reservationId)
      const result = await finalizeReportUploadAction({ ok: false, message: '' }, finalizeForm)

      // The server's own tone, not one derived from `ok`: an intake that
      // succeeded and discarded the bytes is `ok: true` and is not a success.
      setTone(result.tone ?? (result.ok ? 'success' : 'error'))
      setMessage(result.message)
      setPhase(result.ok ? 'done' : 'error')
    } catch (error) {
      fail(
        'The upload did not complete: ' +
          `${error instanceof Error ? error.message : 'unknown error'}. Nothing was recorded.`,
      )
    }
  }

  const busy =
    phase === 'hashing' || phase === 'reserving' || phase === 'uploading' || phase === 'finalizing'

  return (
    <form onSubmit={onSubmit} className="space-y-3">
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label className={LABEL} htmlFor="uploadReportDate">
            Report date
          </label>
          <input
            id="uploadReportDate"
            name="reportDate"
            type="date"
            required
            defaultValue={defaultReportDate}
            className={INPUT}
          />
        </div>
        <div>
          <label className={LABEL} htmlFor="uploadMode">
            Processing mode
          </label>
          <select id="uploadMode" name="mode" defaultValue={defaultMode} className={INPUT}>
            <option value="hermes_job">hermes_job — the Hermes worker leases it</option>
            <option value="manual">manual — an operator works it by hand</option>
          </select>
        </div>
      </div>

      <div>
        <label className={LABEL} htmlFor="uploadFile">
          The exported report
        </label>
        <input
          id="uploadFile"
          name="reportFile"
          type="file"
          accept=".md,.markdown,.html,.htm,.txt,text/markdown,text/html,text/plain"
          onChange={onFileChange}
          className={INPUT}
        />
        <p className="mt-1 text-xs text-space-600">
          Up to {Math.floor(maxBytes / 1024 / 1024)} MB. The file goes straight to private
          storage; the server then reads it back and refuses it unless it hashes to the
          digest computed here before the upload.
        </p>
      </div>

      <div>
        <label className={LABEL} htmlFor="uploadCitationUrls">
          Additional source URLs
        </label>
        <textarea
          id="uploadCitationUrls"
          name="citationUrls"
          rows={3}
          placeholder={'https://example.com/pricing\nhttps://example.com/terms'}
          className={`${INPUT} font-mono text-xs`}
        />
        <p className="mt-1 text-xs text-space-600">
          One per line. A report with no citations at all is refused.
        </p>
      </div>

      <div>
        <label className={LABEL} htmlFor="uploadReferenceUrl">
          ChatGPT conversation URL (optional)
        </label>
        <input
          id="uploadReferenceUrl"
          name="referenceUrl"
          type="url"
          placeholder="https://chatgpt.com/c/…"
          className={INPUT}
        />
      </div>

      <div>
        <label className={LABEL} htmlFor="uploadNotes">
          Notes for the reviewer (optional)
        </label>
        <textarea id="uploadNotes" name="notes" rows={3} className={INPUT} />
      </div>

      <label className="flex items-start gap-2 text-sm text-space-800">
        <input type="checkbox" name="complete" className="mt-1" />
        <span>
          This is the complete report. It finished generating and I have not trimmed it.
        </span>
      </label>

      <label className="flex items-start gap-2 text-sm text-space-800">
        <input type="checkbox" name="replacePrevious" className="mt-1" />
        <span>
          Replace the report already on file for this run. Tick this only if this run
          produced a different answer and you mean to supersede the earlier one.
        </span>
      </label>

      <button
        type="submit"
        disabled={busy}
        className="rounded-full bg-space-900 px-4 py-2 text-sm font-medium text-white hover:bg-space-700 disabled:opacity-50"
      >
        {busy ? 'Working…' : 'Upload the report'}
      </button>

      {busy ? (
        <p role="status" className="text-sm text-space-700">
          {PHASE_LABEL[phase]}
        </p>
      ) : null}

      {message ? (
        <p
          role="status"
          className={`whitespace-pre-wrap text-sm ${TONE_CLASS[tone]}`}
        >
          {message}
        </p>
      ) : null}
    </form>
  )
}
