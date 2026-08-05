/**
 * The voice consultation list.
 *
 * Authenticated, and authenticated before anything is read: `currentOperator()`
 * runs before `listVoiceConsultations()`, so an unauthenticated request is
 * redirected without a single row being fetched. That ordering is the point of
 * this page — the rows behind it carry transcripts and consent records, and a
 * page that queried first and redirected second would have already put them in
 * memory for a request that had no right to them.
 *
 * The list deliberately shows no transcript, no phone number, and no email
 * address: `listVoiceConsultations` does not select them. What it shows is
 * whether a call was recorded, whether it produced a recommendation, and what
 * the email provider actually did.
 */
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { currentOperator } from '@/lib/session'
import { listVoiceConsultations } from '@/lib/voice/consultations'
import { ActionForm } from '../_components/action-form'
import { importVoiceConsultationAction } from './actions'

export const dynamic = 'force-dynamic'
export const metadata = { robots: { index: false, follow: false } }

const EMAIL_STATE_LABEL: Record<string, string> = {
  not_requested: 'No summary requested',
  pending: 'Pending',
  sent: 'Sent',
  failed: 'Provider failed',
  not_configured: 'No provider configured',
}

export default async function ConsultationsPage() {
  const operator = await currentOperator()
  if (!operator) redirect('/admin/sign-in/')

  const consultations = await listVoiceConsultations(50)

  return (
    <div className="mx-auto max-w-4xl px-5 py-12">
      <Link href="/admin/" className="text-sm underline">
        ← Review queue
      </Link>

      <header className="mt-4">
        <h1 className="text-3xl">Voice consultations</h1>
        <p className="mt-2 max-w-2xl text-space-700">
          Signed in as {operator.email} ({operator.role}). Each row is one completed call, recorded
          against the exact approved knowledge release it was answered under. A call&rsquo;s answers
          are scored by the same deterministic recommendation service the website finder uses — the
          ranking itself lives in that session, not here, so a caller and a visitor who say the same
          things get the same answer. Nothing a caller said is evidence, and nothing on this page can
          publish a statement.
        </p>
      </header>

      <section className="mt-10 border-t border-space-200 pt-8">
        <h2 className="text-xl">Import a call</h2>
        <p className="mt-2 max-w-2xl text-sm text-space-700">
          Paste a payload you retrieved from the provider yourself. This is the only way a
          consultation record is created: the provider&rsquo;s post-call webhook is unsigned, so an
          anonymous POST is never allowed to write one. The import is refused outright if the call
          was answered under a release that is no longer approved, if its digest does not match, or
          if any answer does not exactly name a question that release published.
        </p>
        <div className="mt-4">
          <ActionForm action={importVoiceConsultationAction} submitLabel="Import consultation">
            <label className="block text-sm">
              <span className="text-space-700">Consultation payload (JSON)</span>
              <textarea
                name="payload"
                rows={8}
                required
                className="mt-1 w-full rounded border border-space-300 p-2 font-mono text-xs"
                placeholder='{"provenance":{…},"consent":{…},"intake":{…},"email":"…"}'
              />
            </label>
          </ActionForm>
        </div>
      </section>

      <section className="mt-10 border-t border-space-200 pt-8">
        <h2 className="text-xl">Recorded calls</h2>

        {consultations.length === 0 ? (
          <p className="mt-4 text-space-700">
            No consultation has been recorded yet. An empty list here means exactly that — it is not
            a sign that anything failed to load.
          </p>
        ) : (
          <ul className="mt-4 space-y-3">
            {consultations.map((consultation) => (
              <li key={consultation.id} className="rounded border border-space-200 p-4">
                <Link
                  href={`/admin/consultations/${consultation.id}/`}
                  className="text-sm underline"
                >
                  {consultation.capturedAt.toISOString()} · {consultation.provider}
                </Link>
                <p className="mt-1 text-sm text-space-700">
                  Status: {consultation.status}
                  {' · '}
                  {consultation.recommendationSessionId
                    ? 'Recommendation recorded'
                    : 'No recommendation'}
                  {' · '}
                  Summary consent: {consultation.summaryConsent ? 'given' : 'withheld'}
                  {' · '}
                  {EMAIL_STATE_LABEL[consultation.emailState] ?? consultation.emailState}
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
