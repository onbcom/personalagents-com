/**
 * One submitted result, in full.
 *
 * The findings are rendered from the stored payload after re-parsing it, so a
 * payload that no longer satisfies the schema is reported as such rather than
 * half-rendered. The digest is shown because it is what makes "this is the
 * payload that was validated" a checkable statement rather than an assurance.
 */
import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { parseResearchResult } from '@/lib/model-runtime/schemas'
import { sqlOne } from '@/lib/db'
import { currentOperator } from '@/lib/session'
import { ActionForm } from '../../_components/action-form'
import { acceptResultAction, rejectResultAction } from '../../actions'

export const dynamic = 'force-dynamic'
export const metadata = { robots: { index: false, follow: false } }

type ResultRow = {
  id: string
  job_id: string
  version: number
  submitted_via: string
  submitted_by: string
  payload: unknown
  payload_sha256: string
  accepted: boolean
  rejection_reason: string | null
  created_at: Date
}

export default async function AdminResultPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const operator = await currentOperator()
  if (!operator) redirect('/admin/sign-in/')

  const { id } = await params

  let result: ResultRow | null = null
  try {
    result = await sqlOne<ResultRow>(
      `SELECT id, job_id, version, submitted_via, submitted_by, payload,
              payload_sha256, accepted, rejection_reason, created_at
         FROM job_results WHERE id = $1`,
      [id],
    )
  } catch (error) {
    console.error('[admin] result read failed', error)
    return (
      <div className="mx-auto max-w-3xl px-5 py-12">
        <p className="rounded-card bg-space-100 p-5 text-sm text-space-700">
          The result could not be read from the database.
        </p>
      </div>
    )
  }

  if (!result) notFound()

  const parsed = parseResearchResult(result.payload)

  return (
    <div className="mx-auto max-w-4xl px-5 py-12">
      <Link href="/admin/" className="text-sm underline">
        ← Review queue
      </Link>

      <h1 className="mt-4 text-3xl">Submitted result</h1>
      <dl className="mt-4 grid gap-x-8 gap-y-2 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-space-600">Submitted by</dt>
          <dd>
            {result.submitted_by} (via {result.submitted_via})
          </dd>
        </div>
        <div>
          <dt className="text-space-600">Payload sha256</dt>
          <dd className="break-all font-mono text-xs">{result.payload_sha256}</dd>
        </div>
      </dl>

      {!parsed.ok ? (
        <div className="mt-10 rounded-card bg-space-100 p-5">
          <p className="text-sm text-space-700">
            This payload no longer satisfies the result schema and cannot be
            accepted:
          </p>
          <ul className="mt-3 list-disc pl-5 font-mono text-xs text-space-700">
            {parsed.issues.map((issue) => (
              <li key={issue}>{issue}</li>
            ))}
          </ul>
        </div>
      ) : (
        <>
          <section className="mt-10">
            <h2 className="text-xl">Findings ({parsed.value.findings.length})</h2>
            <ul className="mt-5 space-y-6">
              {parsed.value.findings.map((finding, index) => (
                <li
                  key={`${finding.attribute}-${index}`}
                  className="rounded-card border border-space-200 p-5"
                >
                  <p className="font-mono text-xs text-kinetic-700">{finding.attribute}</p>
                  <p className="mt-2">{finding.statement}</p>
                  <blockquote className="mt-3 border-l-2 border-space-300 pl-4 text-sm text-space-700">
                    {finding.sourceExcerpt}
                  </blockquote>
                  <p className="mt-2 break-all font-mono text-xs text-space-600">
                    {finding.sourceUrl} · {finding.sourceType}
                  </p>
                </li>
              ))}
            </ul>
          </section>

          {parsed.value.unanswered.length > 0 ? (
            <section className="mt-10">
              <h2 className="text-xl">Left unanswered</h2>
              <ul className="mt-3 list-disc pl-5 text-space-700">
                {parsed.value.unanswered.map((question) => (
                  <li key={question}>{question}</li>
                ))}
              </ul>
            </section>
          ) : null}
        </>
      )}

      {result.accepted ? (
        <p className="mt-10 rounded-card bg-space-100 p-5 text-sm text-space-700">
          Already accepted. Its claims are in the approval queue.
        </p>
      ) : (
        <section className="mt-12 grid gap-10 border-t border-space-200 pt-8 sm:grid-cols-2">
          <div>
            <h2 className="text-lg">Accept</h2>
            <p className="mt-2 text-sm text-space-700">
              Creates one pending claim per finding. Every source must already be
              captured, or this will refuse and tell you which are missing.
            </p>
            <div className="mt-4">
              <ActionForm action={acceptResultAction} submitLabel="Accept result">
                <input type="hidden" name="resultId" value={result.id} />
              </ActionForm>
            </div>
          </div>

          <div>
            <h2 className="text-lg">Reject</h2>
            <p className="mt-2 text-sm text-space-700">
              Keeps the submission on file and re-queues the job.
            </p>
            <div className="mt-4">
              <ActionForm action={rejectResultAction} submitLabel="Reject result" destructive>
                <input type="hidden" name="resultId" value={result.id} />
                <textarea
                  name="reason"
                  required
                  minLength={3}
                  maxLength={2000}
                  rows={3}
                  placeholder="Why is this being rejected?"
                  className="w-full rounded-md border border-space-300 px-3 py-2 text-sm"
                />
              </ActionForm>
            </div>
          </div>
        </section>
      )}
    </div>
  )
}
