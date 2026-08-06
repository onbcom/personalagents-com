/**
 * Implementation-assistance requests: the people waiting to hear back.
 *
 * This page is the reader that `consultation_requests` never had. Before it,
 * a visitor could ask for help, be acknowledged, and sit in the database
 * unseen — so the column this list leads with is not the request, it is whether
 * a human was ever told about it.
 *
 * Authenticated before anything is read: `currentOperator()` runs ahead of
 * `listImplementationRequests()`, so an unauthenticated request is redirected
 * without a row being fetched. These rows hold visitor email addresses, their
 * consent records, and free text they wrote; a page that queried first and
 * redirected second would already have put all of it in memory for a request
 * with no right to it.
 *
 * A read failure says so rather than rendering an empty list. An empty queue and
 * an unreadable queue look identical, and the second is the one where somebody
 * is waiting and nobody knows.
 */
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { currentOperator } from '@/lib/session'
import { listImplementationRequests } from '@/lib/consultations/requests'
import { ownerAlertEmail } from '@/lib/env'
import { ALERT_LABEL, needsAttention } from './labels'

export const dynamic = 'force-dynamic'
export const metadata = { robots: { index: false, follow: false } }

export default async function AdminRequestsPage() {
  const operator = await currentOperator()
  if (!operator) redirect('/admin/sign-in/')

  let requests: Awaited<ReturnType<typeof listImplementationRequests>> = []
  let readError: string | null = null
  try {
    requests = await listImplementationRequests(50)
  } catch (error) {
    console.error('[admin] assistance request queue read failed', error)
    readError = error instanceof Error ? error.message : 'Unknown error.'
  }

  const unannounced = requests.filter((request) => needsAttention(request.ownerAlertState))
  const alertAddress = ownerAlertEmail()

  return (
    <div className="mx-auto max-w-4xl px-5 py-12">
      <Link href="/admin/" className="text-sm underline">
        ← Review queue
      </Link>

      <header className="mt-4">
        <h1 className="text-3xl">Implementation requests</h1>
        <p className="mt-2 max-w-2xl text-space-700">
          Signed in as {operator.email} ({operator.role}). Each row is a visitor who finished the
          finder and asked for help implementing what it recommended, under their own contact
          consent. They were told the setup service is not open and that no reply is guaranteed —
          so nothing here is late, but everything here is somebody waiting.
        </p>
        {alertAddress ? (
          <p className="mt-2 text-sm text-space-600">
            Alerts are sent to <span className="font-mono">{alertAddress}</span>.
          </p>
        ) : (
          <p className="mt-2 rounded-card bg-amber-50 p-4 text-sm text-amber-800">
            No owner alert address is configured, so no request on this page has been announced to
            anyone by email. This list is currently the only way any of them is visible. Set{' '}
            <span className="font-mono">OWNER_ALERT_EMAIL</span> and retry the alerts below.
          </p>
        )}
      </header>

      {readError ? (
        <p className="mt-10 rounded-card bg-space-100 p-5 text-sm text-space-700">
          The queue could not be read: {readError}
        </p>
      ) : (
        <section className="mt-10 border-t border-space-200 pt-8">
          <h2 className="text-xl">
            Requests ({requests.length})
            {unannounced.length > 0 ? (
              <span className="ml-2 text-base text-red-800">
                · {unannounced.length} with nobody notified
              </span>
            ) : null}
          </h2>

          {requests.length === 0 ? (
            <p className="mt-4 text-space-700">
              Nobody has asked for implementation help yet. An empty list here means exactly that —
              it is not a sign that anything failed to load.
            </p>
          ) : (
            <ul className="mt-4 space-y-3">
              {requests.map((request) => (
                <li key={request.id} className="rounded border border-space-200 p-4">
                  <Link href={`/admin/requests/${request.id}/`} className="text-sm underline">
                    {request.createdAt.toISOString()} · {request.email}
                  </Link>
                  <p className="mt-1 text-sm text-space-700">
                    Status: {request.status}
                    {' · '}
                    <span
                      className={
                        needsAttention(request.ownerAlertState) ? 'text-red-800' : undefined
                      }
                    >
                      {ALERT_LABEL[request.ownerAlertState] ?? request.ownerAlertState}
                    </span>
                    {request.ownerAlertAttempts > 0
                      ? ` · ${request.ownerAlertAttempts} attempt(s)`
                      : null}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  )
}
