/**
 * Conflicts awaiting a decision.
 *
 * Every row here is the publication gate withholding two claims because their
 * sources disagree. That withholding is correct — the site says nothing rather
 * than guessing — but it is not a resting state, so this is a list of things to
 * open and read, not a count to feel informed by.
 *
 * Nothing is decidable from this page. The decision needs both sources side by
 * side, which is what /admin/conflicts/[id]/ is for.
 */
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { listOpenConflicts } from '@/lib/evidence/conflict-review'
import { currentOperator } from '@/lib/session'

export const dynamic = 'force-dynamic'
export const metadata = { robots: { index: false, follow: false } }

export default async function AdminConflictsPage() {
  const operator = await currentOperator()
  if (!operator) redirect('/admin/sign-in/')

  let conflicts: Awaited<ReturnType<typeof listOpenConflicts>> = []
  let error: string | null = null
  try {
    conflicts = await listOpenConflicts(100)
  } catch (caught) {
    console.error('[admin] conflict queue read failed', caught)
    error = caught instanceof Error ? caught.message : 'Unknown error.'
  }

  return (
    <div className="mx-auto max-w-4xl px-5 py-12">
      <header>
        <Link href="/admin/" className="text-sm underline">
          ← Review queue
        </Link>
        <h1 className="mt-4 text-3xl">Conflicts awaiting a decision</h1>
        <p className="mt-3 max-w-2xl text-space-700">
          Two captured sources disagree about the same attribute. Until someone
          decides, both claims are withheld from every public page — so an open
          conflict is evidence the site is currently unable to use.
        </p>
      </header>

      {error ? (
        <p className="mt-10 rounded-card bg-space-100 p-5 text-sm text-space-700">
          The queue could not be read: {error}
        </p>
      ) : conflicts.length === 0 ? (
        <p className="mt-10 text-space-600">No open conflicts.</p>
      ) : (
        <ul className="mt-10 space-y-6">
          {conflicts.map((conflict) => (
            <li
              key={conflict.conflictId}
              className="rounded-card border border-space-200 p-6"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-3">
                <p className="font-mono text-xs text-kinetic-700">
                  {conflict.attribute}
                </p>
                <p className="text-xs text-space-600">
                  {conflict.platformName} · detected {conflict.detectedLabel}
                </p>
              </div>

              <dl className="mt-4 grid gap-x-8 gap-y-3 text-sm sm:grid-cols-2">
                <div>
                  <dt className="text-space-600">One source says</dt>
                  <dd className="mt-1">{conflict.claimAStatement}</dd>
                </div>
                <div>
                  <dt className="text-space-600">The other says</dt>
                  <dd className="mt-1">{conflict.claimBStatement}</dd>
                </div>
              </dl>

              <p className="mt-5">
                <Link
                  href={`/admin/conflicts/${conflict.conflictId}/`}
                  className="text-sm underline"
                >
                  Read both sources and decide
                </Link>
              </p>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
