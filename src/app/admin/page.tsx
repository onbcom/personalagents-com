/**
 * The review queue.
 *
 * This page is the whole operating surface of the research process: work that a
 * human owes a decision. It is deliberately a list of things to read, not a
 * dashboard of numbers — the numbers would let someone feel informed without
 * having read anything.
 */
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { pendingClaims, pendingResults } from '@/lib/evidence/review'
import { listJobs } from '@/lib/model-runtime/queue'
import {
  describeReportProgress,
  listResearchReports,
  summariseReportIdentity,
} from '@/lib/research/status'
import { modelRuntimeMode } from '@/lib/env'
import { currentOperator } from '@/lib/session'

// Nothing here may be cached or prerendered: it is per-operator, and it is the
// state of a queue.
export const dynamic = 'force-dynamic'

export const metadata = { robots: { index: false, follow: false } }

type Loaded<T> = { ok: true; value: T } | { ok: false; error: string }

/**
 * Reads that must not take the page down.
 *
 * An unconfigured or unreachable database should produce a page that says so,
 * not a stack trace, because the operator seeing it is the person who would fix
 * it.
 */
async function load<T>(fn: () => Promise<T>): Promise<Loaded<T>> {
  try {
    return { ok: true, value: await fn() }
  } catch (error) {
    console.error('[admin] queue read failed', error)
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Unknown error.',
    }
  }
}

export default async function AdminPage() {
  const operator = await currentOperator()
  if (!operator) redirect('/admin/sign-in/')

  const [results, claims, jobs, reports] = await Promise.all([
    load(() => pendingResults(25)),
    load(() => pendingClaims(1)),
    load(() => listJobs(undefined, 15)),
    load(() => listResearchReports(15)),
  ])

  return (
    <div className="mx-auto max-w-6xl px-5 py-12">
      <header className="flex flex-wrap items-baseline justify-between gap-4">
        <div>
          <h1 className="text-3xl">Review queue</h1>
          <p className="mt-2 text-space-700">
            Signed in as {operator.email} ({operator.role}). Processing mode:{' '}
            <code className="font-mono text-sm">{modelRuntimeMode()}</code>.
          </p>
        </div>
        <div className="flex flex-wrap gap-5">
          <Link href="/admin/claims/" className="text-sm underline">
            Claims awaiting approval
          </Link>
          <Link href="/admin/conflicts/" className="text-sm underline">
            Conflicts awaiting a decision
          </Link>
          <Link href="/admin/requests/" className="text-sm underline">
            Implementation requests
          </Link>
          <Link href="/admin/voice/" className="text-sm underline">
            Persia knowledge releases
          </Link>
        </div>
      </header>

      {!results.ok ? (
        <p className="mt-10 rounded-card bg-space-100 p-5 text-sm text-space-700">
          The queue could not be read: {results.error}
        </p>
      ) : (
        <section className="mt-12">
          <h2 className="text-xl">Submitted results ({results.value.length})</h2>
          <p className="mt-2 max-w-2xl text-space-700">
            Each of these is research output that has not been read by a person.
            Accepting one creates claims in the pending state; it does not
            publish anything.
          </p>

          {results.value.length === 0 ? (
            <p className="mt-6 text-space-600">Nothing waiting.</p>
          ) : (
            <ul className="mt-6 space-y-px overflow-hidden rounded-card border border-space-200 bg-space-200">
              {results.value.map((result) => (
                <li key={result.id} className="flex flex-wrap items-baseline justify-between gap-3 bg-white p-5">
                  <div>
                    <Link href={`/admin/results/${result.id}/`} className="underline">
                      {result.platform_slug ?? 'unassigned platform'}
                    </Link>
                    <p className="mt-1 text-sm text-space-600">
                      {result.finding_count} finding(s) · via {result.submitted_via} ·{' '}
                      {result.submitted_by}
                    </p>
                  </div>
                  <time className="font-mono text-xs text-space-600">
                    {new Date(result.created_at).toISOString().slice(0, 16).replace('T', ' ')}
                  </time>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {claims.ok && claims.value.length > 0 ? (
        <p className="mt-10 rounded-card bg-space-100 p-5 text-sm text-space-700">
          There are claims awaiting individual approval.{' '}
          <Link href="/admin/claims/" className="underline">
            Review them
          </Link>
          .
        </p>
      ) : null}

      {reports.ok && reports.value.length > 0 ? (
        <section className="mt-16">
          <h2 className="text-xl">Research reports in processing</h2>
          <p className="mt-2 max-w-2xl text-space-700">
            Submitted reports and where each one is between intake and a readable
            result. Nothing listed here is verified or public.
          </p>
          <ul className="mt-6 space-y-px overflow-hidden rounded-card border border-space-200 bg-space-200">
            {reports.value.map((report) => {
              const progress = describeReportProgress(report)
              // Said here as well as on the report's own screen: a held or
              // replaced report that reads like every other row is one an
              // operator has to open to find out about.
              const identity = summariseReportIdentity(report)
              return (
                <li
                  key={report.id}
                  className="flex flex-wrap items-baseline justify-between gap-3 bg-white p-5"
                >
                  <div>
                    <Link href={`/admin/research/${report.id}/`} className="underline">
                      {report.platformSlug}
                    </Link>
                    {identity.blocked ? (
                      <span className="ml-2 text-sm text-red-800">{identity.label}</span>
                    ) : null}
                    <p className="mt-1 text-sm text-space-600">
                      {progress.label} · {report.processingMode} · attempt{' '}
                      {progress.attemptsUsed}/{report.maxAttempts}
                    </p>
                  </div>
                  <time className="font-mono text-xs text-space-600">
                    {report.reportDate}
                  </time>
                </li>
              )
            })}
          </ul>
        </section>
      ) : null}

      {jobs.ok && jobs.value.length > 0 ? (
        <section className="mt-16">
          <h2 className="text-xl">Recent jobs</h2>
          <div className="table-scroll mt-6">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="border-b border-space-200 text-left">
                  <th className="py-2 pr-4 font-medium">Kind</th>
                  <th className="py-2 pr-4 font-medium">Status</th>
                  <th className="py-2 pr-4 font-medium">Attempts</th>
                  <th className="py-2 font-medium">Last error</th>
                </tr>
              </thead>
              <tbody>
                {jobs.value.map((job) => (
                  <tr key={job.id} className="border-b border-space-200 align-top">
                    <td className="py-2 pr-4 font-mono text-xs">{job.kind}</td>
                    <td className="py-2 pr-4">{job.status}</td>
                    <td className="py-2 pr-4">
                      {job.attempts}/{job.max_attempts}
                    </td>
                    <td className="py-2 text-space-600">{job.last_error ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
    </div>
  )
}
