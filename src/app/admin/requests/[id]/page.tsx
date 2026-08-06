/**
 * One implementation-assistance request, in full.
 *
 * This is the screen the owner alert links to instead of quoting. The alert
 * email carries the minimum a person needs to act — which request, who to reply
 * to, what they consented to — and everything the visitor actually wrote is
 * here, behind the sign-in, where it can be access-controlled and, if it ever
 * has to be, removed. Free text a visitor typed may contain anything they
 * happened to paste; an inbox is not the place for it.
 *
 * Authenticated before anything is read, the same ordering as every other admin
 * screen and for the same reason: the row holds an email address, a consent
 * record, and that free text, so an unauthenticated request is redirected before
 * the query runs rather than after the page renders.
 */
import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { currentOperator } from '@/lib/session'
import {
  MAX_OWNER_ALERT_ATTEMPTS,
  getImplementationRequest,
  ownerAlertAttemptIsLive,
} from '@/lib/consultations/requests'
import { ActionForm } from '../../_components/action-form'
import { retryOwnerAlertAction } from '../actions'
import { ALERT_LABEL, needsAttention } from '../labels'

export const dynamic = 'force-dynamic'
export const metadata = { robots: { index: false, follow: false } }

function Field({ label, value }: { label: string; value: string }) {
  return (
    <li className="text-sm">
      <span className="font-medium">{label}:</span> <span className="text-space-700">{value}</span>
    </li>
  )
}

export default async function AdminRequestPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const operator = await currentOperator()
  if (!operator) redirect('/admin/sign-in/')

  const { id } = await params
  const request = await getImplementationRequest(id)
  if (!request) notFound()

  const attemptsLeft = Math.max(MAX_OWNER_ALERT_ATTEMPTS - request.ownerAlertAttempts, 0)

  // What this screen offers has to agree with what the service will actually
  // do. A retry button on an announced request invites an action whose best
  // possible outcome is "it was already sent", and a button is not a neutral
  // thing to offer: it is this page telling an operator that retrying is the
  // reasonable next move. For a row a human has already been told about, and
  // for one whose attempt is running right now, it is not.
  const announced = request.ownerAlertState === 'sent'
  const attemptInFlight = ownerAlertAttemptIsLive(
    request.ownerAlertState,
    request.ownerAlertLastAttemptAt,
  )
  const exhausted = attemptsLeft === 0 && !announced

  return (
    <div className="mx-auto max-w-3xl px-5 py-12">
      <Link href="/admin/requests/" className="text-sm underline">
        ← Implementation requests
      </Link>

      <header className="mt-4">
        <h1 className="text-3xl">Implementation request</h1>
        <p className="mt-2 font-mono text-xs text-space-600">{request.id}</p>
      </header>

      <section className="mt-10 border-t border-space-200 pt-8">
        <h2 className="text-xl">Who asked, and what they agreed to</h2>
        <ul className="mt-4 space-y-2">
          <Field label="Reply to" value={request.email} />
          <Field label="Received" value={request.createdAt.toISOString()} />
          <Field label="Working status" value={request.status} />
          <Field
            label="Contact consent"
            value={
              request.contactConsentVersion
                ? `${request.contactConsentVersion}, recorded ${
                    request.contactConsentAt?.toISOString() ?? 'at an unrecorded time'
                  }`
                : 'none recorded'
            }
          />
          <Field
            label="Finder session"
            value={request.sessionId ?? 'none — the session was removed or never linked'}
          />
        </ul>
        <p className="mt-4 max-w-2xl text-sm text-space-600">
          They consented to being contacted about implementation help specifically. That is not
          consent to be added to any list, and it is not a purchase — /setup/ told them the service
          is not open and that no reply is guaranteed.
        </p>
      </section>

      <section className="mt-10 border-t border-space-200 pt-8">
        <h2 className="text-xl">What they wrote</h2>
        {request.notes ? (
          <p className="mt-4 whitespace-pre-wrap rounded border border-space-200 bg-space-50 p-4 text-sm text-space-800">
            {request.notes}
          </p>
        ) : (
          <p className="mt-4 text-sm text-space-700">They left no note.</p>
        )}
        <p className="mt-3 max-w-2xl text-sm text-space-600">
          This is unedited text a visitor typed. It is shown here and deliberately never included
          in the alert email.
        </p>
      </section>

      <section className="mt-10 border-t border-space-200 pt-8">
        <h2 className="text-xl">Was a human told?</h2>
        <ul className="mt-4 space-y-2">
          <li className="text-sm">
            <span className="font-medium">Alert:</span>{' '}
            <span
              className={needsAttention(request.ownerAlertState) ? 'text-red-800' : 'text-space-700'}
            >
              {ALERT_LABEL[request.ownerAlertState] ?? request.ownerAlertState}
            </span>
          </li>
          <Field
            label="Attempts"
            value={`${request.ownerAlertAttempts} of ${MAX_OWNER_ALERT_ATTEMPTS} used`}
          />
          <Field
            label="Last attempt"
            value={request.ownerAlertLastAttemptAt?.toISOString() ?? 'never attempted'}
          />
          {request.ownerAlertError ? (
            <Field label="Last provider error" value={request.ownerAlertError} />
          ) : null}
        </ul>

        {announced ? (
          <p className="mt-6 rounded-card bg-space-50 p-4 text-sm text-space-700">
            A human has been told about this request, so there is nothing left to announce and no
            retry is offered. Reply to the address above directly.
          </p>
        ) : attemptInFlight ? (
          <p className="mt-6 rounded-card bg-space-50 p-4 text-sm text-space-700">
            An attempt is in flight right now. Reload in a moment to see how it ended — retrying
            while it is running would only stand down rather than send a second copy.
          </p>
        ) : exhausted ? (
          <p className="mt-6 rounded-card bg-amber-50 p-4 text-sm text-amber-800">
            Every alert attempt for this request has been used, so it will not be retried. The
            request itself is intact — reply to the address above directly.
          </p>
        ) : (
          <div className="mt-6">
            <p className="max-w-2xl text-sm text-space-700">
              Retrying sends the alert to the configured owner address again. It is bounded:{' '}
              {attemptsLeft} attempt(s) remain, and if another attempt is already in flight this
              one stands down rather than sending a second copy. Nothing is sent to the visitor.
            </p>
            <div className="mt-4">
              <ActionForm action={retryOwnerAlertAction} submitLabel="Retry the owner alert">
                <input type="hidden" name="requestId" value={request.id} />
              </ActionForm>
            </div>
          </div>
        )}
      </section>
    </div>
  )
}
