/**
 * Start a Deep Research run, then bring the report back.
 *
 * Two steps on one screen, because they are two halves of one action separated
 * by however long ChatGPT takes: pick a platform and copy the prompt, then paste
 * the finished report in. The run id printed in the prompt is the same one the
 * form below posts, which is what lets the report be matched to the run that
 * produced it.
 *
 * The step split is a GET, not client state, so the whole page works without
 * JavaScript and a copied URL reopens the same run.
 */
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { randomUUID } from 'node:crypto'
import { sql } from '@/lib/db'
import {
  directUploadReadiness,
  modelRuntimeMode,
  maxDirectUploadReportBytes,
  maxReportBytes,
} from '@/lib/env'
import { currentOperator } from '@/lib/session'
import {
  DEEP_RESEARCH_PROMPT_VERSION,
  renderDeepResearchPrompt,
} from '@/lib/research/prompt'
import { ACCEPTED_CONTENT_TYPES } from '@/lib/research/intake'
import { ActionForm } from '../../_components/action-form'
import { submitResearchReportAction } from '../actions'
import { DirectUpload } from './direct-upload'
import {
  DIRECT_UPLOAD_REBUILD_REQUIRED_MESSAGE,
  DIRECT_UPLOAD_UNAVAILABLE_MESSAGE,
} from '@/lib/research/upload'

// Per-operator, and it mints a fresh run id on each render. Caching it would
// hand two runs the same id.
export const dynamic = 'force-dynamic'

export const metadata = { robots: { index: false, follow: false } }

type PlatformRow = {
  id: string
  slug: string
  name: string
  homepage_url: string | null
  status: string
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const LABEL = 'block text-sm font-medium text-space-800'
const INPUT =
  'mt-1 w-full rounded-lg border border-space-300 bg-white px-3 py-2 text-sm text-space-900'

export default async function NewResearchPage({
  searchParams,
}: {
  searchParams: Promise<{ platform?: string }>
}) {
  const operator = await currentOperator()
  if (!operator) redirect('/admin/sign-in/')

  const { platform: requested } = await searchParams

  let platforms: PlatformRow[] = []
  let readError: string | null = null
  try {
    platforms = await sql<PlatformRow>(
      `SELECT id, slug, name, homepage_url, status
         FROM platforms
        WHERE status <> 'withdrawn'
        ORDER BY name ASC
        LIMIT 200`,
    )
  } catch (error) {
    // An unreachable database should say so to the person who would fix it,
    // rather than rendering an error boundary.
    console.error('[admin] platform read failed', error)
    readError = error instanceof Error ? error.message : 'Unknown error.'
  }

  const selected =
    requested && UUID.test(requested)
      ? (platforms.find((row) => row.id === requested) ?? null)
      : null

  // Minted per render, and printed into the prompt the operator copies.
  const researchRunId = randomUUID()
  const today = new Date().toISOString().slice(0, 10)
  // The same decision `reserveReportUpload` makes, from the same source, so the
  // screen cannot offer an uploader whose signed URL the server would refuse —
  // or whose PUT the delivered Content-Security-Policy would block.
  const uploadReadiness = directUploadReadiness()

  const prompt = selected
    ? renderDeepResearchPrompt({
        platformName: selected.name,
        platformSlug: selected.slug,
        homepageUrl: selected.homepage_url,
        researchRunId,
      })
    : null

  return (
    <div className="mx-auto max-w-4xl px-5 py-12">
      <header>
        <p className="font-mono text-xs text-space-600">
          <Link href="/admin/" className="underline">
            Review queue
          </Link>{' '}
          / new research
        </p>
        <h1 className="mt-3 text-3xl">Deep Research intake</h1>
        <p className="mt-3 max-w-2xl text-space-700">
          Copy the prompt, run it yourself in ChatGPT with Deep Research selected,
          then bring the whole report back here. Nothing on this page calls a model
          or reads your ChatGPT account — the run is yours, and this is where its
          output becomes a record.
        </p>
        <p className="mt-2 max-w-2xl text-sm text-space-600">
          A submitted report is unverified and unpublished. It becomes a queue item
          a person owes a read; no claim reaches a public page until the claims from
          it are reviewed and a profile revision is approved.
        </p>
      </header>

      {readError ? (
        <p className="mt-10 rounded-card bg-space-100 p-5 text-sm text-space-700">
          The platform list could not be read: {readError}
        </p>
      ) : null}

      <section className="mt-12">
        <h2 className="text-xl">1. Which platform</h2>
        {platforms.length === 0 && !readError ? (
          <p className="mt-4 text-space-600">
            There are no platforms on file yet, so there is nothing to research.
          </p>
        ) : (
          <form method="get" className="mt-4 flex flex-wrap items-end gap-3">
            <div className="min-w-64">
              <label className={LABEL} htmlFor="platform">
                Platform
              </label>
              <select
                id="platform"
                name="platform"
                defaultValue={selected?.id ?? ''}
                className={INPUT}
              >
                <option value="">Choose…</option>
                {platforms.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.name} ({row.status})
                  </option>
                ))}
              </select>
            </div>
            <button
              type="submit"
              className="rounded-full bg-space-900 px-4 py-2 text-sm font-medium text-white hover:bg-space-700"
            >
              Generate the prompt
            </button>
          </form>
        )}
      </section>

      {selected && prompt ? (
        <>
          <section className="mt-16">
            <h2 className="text-xl">2. Copy this prompt</h2>
            <p className="mt-2 max-w-2xl text-space-700">
              Run id <code className="font-mono text-sm">{researchRunId}</code>. It is
              printed inside the prompt and posted with the report below, so the two
              can be matched. Reloading this page mints a new one.
            </p>
            <label className={`${LABEL} mt-5`} htmlFor="promptText">
              Prompt (select all, copy)
            </label>
            <textarea
              id="promptText"
              readOnly
              rows={16}
              value={prompt}
              className={`${INPUT} font-mono text-xs`}
            />
          </section>

          <section className="mt-16">
            <h2 className="text-xl">3. Bring the report back</h2>
            <p className="mt-2 max-w-2xl text-space-700">
              Paste the whole report, or attach the export. Accepted formats:{' '}
              {Object.keys(ACCEPTED_CONTENT_TYPES).join(', ')} — Markdown is
              preferred, because its links survive. Up to{' '}
              {Math.floor(maxReportBytes() / 1024 / 1024)} MB.
            </p>

            <div className="mt-6 rounded-card border border-space-200 bg-white p-6">
              <ActionForm action={submitResearchReportAction} submitLabel="Submit the report">
                <input type="hidden" name="platformId" value={selected.id} />
                <input type="hidden" name="researchRunId" value={researchRunId} />
                <input
                  type="hidden"
                  name="promptVersion"
                  value={DEEP_RESEARCH_PROMPT_VERSION}
                />

                <div className="grid gap-4 sm:grid-cols-2">
                  <div>
                    <label className={LABEL} htmlFor="reportDate">
                      Report date
                    </label>
                    <input
                      id="reportDate"
                      name="reportDate"
                      type="date"
                      required
                      defaultValue={today}
                      className={INPUT}
                    />
                  </div>
                  <div>
                    <label className={LABEL} htmlFor="mode">
                      Processing mode
                    </label>
                    <select
                      id="mode"
                      name="mode"
                      defaultValue={modelRuntimeMode()}
                      className={INPUT}
                    >
                      <option value="hermes_job">
                        hermes_job — the Hermes worker leases it
                      </option>
                      <option value="manual">manual — an operator works it by hand</option>
                    </select>
                    <p className="mt-1 text-xs text-space-600">
                      Both are asynchronous. Neither calls a metered model API.
                    </p>
                  </div>
                </div>

                <div>
                  <label className={LABEL} htmlFor="reportText">
                    Report text
                  </label>
                  <textarea
                    id="reportText"
                    name="reportText"
                    rows={12}
                    placeholder="Paste the full report, links and all."
                    className={`${INPUT} font-mono text-xs`}
                  />
                </div>

                <div>
                  <label className={LABEL} htmlFor="reportFile">
                    …or attach the export
                  </label>
                  <input
                    id="reportFile"
                    name="reportFile"
                    type="file"
                    accept=".md,.markdown,.html,.htm,.txt,text/markdown,text/html,text/plain"
                    className={INPUT}
                  />
                  <p className="mt-1 text-xs text-space-600">
                    A file takes precedence over pasted text.
                  </p>
                </div>

                <div>
                  <label className={LABEL} htmlFor="citationUrls">
                    Additional source URLs
                  </label>
                  <textarea
                    id="citationUrls"
                    name="citationUrls"
                    rows={4}
                    placeholder={'https://example.com/pricing\nhttps://example.com/terms'}
                    className={`${INPUT} font-mono text-xs`}
                  />
                  <p className="mt-1 text-xs text-space-600">
                    One per line. Links already in the report are kept automatically;
                    these are added to the same inventory. A report with no citations
                    at all is refused.
                  </p>
                </div>

                <div>
                  <label className={LABEL} htmlFor="referenceUrl">
                    ChatGPT conversation URL (optional)
                  </label>
                  <input
                    id="referenceUrl"
                    name="referenceUrl"
                    type="url"
                    placeholder="https://chatgpt.com/c/…"
                    className={INPUT}
                  />
                  <p className="mt-1 text-xs text-space-600">
                    Reference only. It is not the durable report and is never fetched.
                  </p>
                </div>

                <div>
                  <label className={LABEL} htmlFor="notes">
                    Notes for the reviewer (optional)
                  </label>
                  <textarea id="notes" name="notes" rows={3} className={INPUT} />
                </div>

                <label className="flex items-start gap-2 text-sm text-space-800">
                  <input
                    type="checkbox"
                    name="complete"
                    required
                    className="mt-1"
                  />
                  <span>
                    This is the complete report. It finished generating and I have not
                    trimmed it.
                  </span>
                </label>
              </ActionForm>
            </div>
          </section>

          <section className="mt-16">
            <h2 className="text-xl">4. …or upload a large export directly</h2>
            <p className="mt-2 max-w-2xl text-space-700">
              For a report over {Math.floor(maxReportBytes() / 1024 / 1024)} MB. The file
              goes straight to private storage through a short-lived signed URL instead of
              through this form, and the server then reads the stored object back and
              refuses it unless it is exactly the size and digest that were authorised
              before the upload. Up to{' '}
              {Math.floor(maxDirectUploadReportBytes() / 1024 / 1024)} MB.
            </p>
            <p className="mt-2 max-w-2xl text-sm text-space-600">
              This step needs JavaScript, because the file is hashed here and sent to
              storage before anything is recorded. Everything else on this page works
              without it.
            </p>

            <div className="mt-6 rounded-card border border-space-200 bg-white p-6">
              {uploadReadiness.ready ? (
                <DirectUpload
                  platformId={selected.id}
                  researchRunId={researchRunId}
                  promptVersion={DEEP_RESEARCH_PROMPT_VERSION}
                  defaultReportDate={today}
                  defaultMode={modelRuntimeMode()}
                  maxBytes={maxDirectUploadReportBytes()}
                />
              ) : (
                // Rendered instead of the form, not alongside a disabled one: an
                // operator filling in a form that cannot possibly succeed is
                // being told something untrue by the screen.
                <p className="whitespace-pre-wrap text-sm text-space-700">
                  {uploadReadiness.reason === 'not_enabled'
                    ? DIRECT_UPLOAD_UNAVAILABLE_MESSAGE
                    : DIRECT_UPLOAD_REBUILD_REQUIRED_MESSAGE}
                </p>
              )}
            </div>
          </section>
        </>
      ) : null}
    </div>
  )
}
