/**
 * Claim-by-claim approval.
 *
 * Each claim is shown next to the exact excerpt that is supposed to support it,
 * because the reviewer's job is to compare those two things and nothing else.
 * There is no "approve all": approving in bulk is the same as not reviewing.
 */
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { pendingClaims } from '@/lib/evidence/review'
import { currentOperator } from '@/lib/session'
import { ActionForm } from '../_components/action-form'
import { reviewClaimAction } from '../actions'

export const dynamic = 'force-dynamic'
export const metadata = { robots: { index: false, follow: false } }

export default async function AdminClaimsPage() {
  const operator = await currentOperator()
  if (!operator) redirect('/admin/sign-in/')

  let claims: Awaited<ReturnType<typeof pendingClaims>> = []
  let error: string | null = null
  try {
    claims = await pendingClaims(100)
  } catch (caught) {
    console.error('[admin] claim queue read failed', caught)
    error = caught instanceof Error ? caught.message : 'Unknown error.'
  }

  return (
    <div className="mx-auto max-w-4xl px-5 py-12">
      <header>
        <Link href="/admin/" className="text-sm underline">
          ← Review queue
        </Link>
        <h1 className="mt-4 text-3xl">Claims awaiting approval</h1>
        <p className="mt-3 text-space-700">
          Approve a claim only if the excerpt below it says what the statement
          says. If the excerpt is close but not conclusive, use “needs info” —
          that is what it is for.
        </p>
      </header>

      {error ? (
        <p className="mt-10 rounded-card bg-space-100 p-5 text-sm text-space-700">
          The queue could not be read: {error}
        </p>
      ) : claims.length === 0 ? (
        <p className="mt-10 text-space-600">Nothing awaiting approval.</p>
      ) : (
        <ul className="mt-10 space-y-8">
          {claims.map((claim) => (
            <li key={claim.id} className="rounded-card border border-space-200 p-6">
              <p className="font-mono text-xs text-kinetic-700">{claim.attribute}</p>
              <p className="mt-2 text-lg">{claim.statement}</p>

              <blockquote className="mt-4 border-l-2 border-space-300 pl-4 text-space-700">
                {claim.source_excerpt}
              </blockquote>
              <p className="mt-2 break-all font-mono text-xs text-space-600">
                {claim.source_url}
              </p>
              <p className="mt-1 text-xs text-space-600">
                Expires {new Date(claim.expires_at).toISOString().slice(0, 10)}
              </p>

              <div className="mt-5 border-t border-space-200 pt-5">
                <ActionForm action={reviewClaimAction} submitLabel="Record decision">
                  <input type="hidden" name="claimId" value={claim.id} />
                  <div className="flex flex-wrap items-center gap-4">
                    <label className="text-sm">
                      <span className="sr-only">Decision</span>
                      <select
                        name="decision"
                        defaultValue="approved"
                        className="rounded-md border border-space-300 px-3 py-2 text-sm"
                      >
                        <option value="approved">Approve</option>
                        <option value="needs_info">Needs info</option>
                        <option value="rejected">Reject</option>
                      </select>
                    </label>
                    <input
                      type="text"
                      name="note"
                      placeholder="Note (optional)"
                      maxLength={2000}
                      className="min-w-56 flex-1 rounded-md border border-space-300 px-3 py-2 text-sm"
                    />
                  </div>
                </ActionForm>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
