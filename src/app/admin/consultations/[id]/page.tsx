/**
 * One voice consultation, in full.
 *
 * Authenticated before anything is read, for the same reason the list page is:
 * this is the only view in the application that shows a caller's transcript and
 * phone number, so an unauthenticated request must be redirected before the row
 * is fetched, not after it is rendered.
 *
 * What it shows is what an operator has to be able to check: which release and
 * rubric the call was bound to, what was consented to and under which version,
 * which answers were accepted (only ones that exactly matched a published
 * question), which recommendation session the deterministic service produced,
 * and what the email provider actually did. No secret is displayed — the
 * recommendation session's access token is never selected, and no provider
 * credential appears anywhere on this path.
 */
import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { currentOperator } from '@/lib/session'
import { readVoiceConsultation } from '@/lib/voice/consultations'
import { ActionForm } from '../../_components/action-form'
import { redactConsultationAction } from '../actions'

export const dynamic = 'force-dynamic'
export const metadata = { robots: { index: false, follow: false } }

function ConsentRow({
  label,
  consent,
}: {
  label: string
  consent: { granted: boolean; version: string | null; at: Date | null }
}) {
  return (
    <li className="text-sm">
      <span className="font-medium">{label}:</span>{' '}
      {consent.granted ? 'given' : 'withheld'}
      {consent.granted && consent.version ? (
        <span className="text-space-700">
          {' '}
          — {consent.version}, {consent.at?.toISOString()}
        </span>
      ) : null}
    </li>
  )
}

export default async function ConsultationDetailPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const operator = await currentOperator()
  if (!operator) redirect('/admin/sign-in/')

  const { id } = await params
  const consultation = await readVoiceConsultation(id)
  if (!consultation) notFound()

  return (
    <div className="mx-auto max-w-3xl px-5 py-12">
      <Link href="/admin/consultations/" className="text-sm underline">
        ← Voice consultations
      </Link>

      <header className="mt-4">
        <h1 className="text-3xl">Consultation {consultation.capturedAt.toISOString()}</h1>
        <p className="mt-2 text-space-700">
          {consultation.provider} · {consultation.ingestSource} · status {consultation.status}
        </p>
      </header>

      <section className="mt-8 border-t border-space-200 pt-6">
        <h2 className="text-xl">What it was answered under</h2>
        <ul className="mt-3 space-y-1 text-sm text-space-700">
          <li>
            Knowledge release{' '}
            <Link href={`/admin/voice/${consultation.releaseId}/`} className="underline">
              {consultation.releaseId}
            </Link>
          </li>
          <li>Release digest {consultation.releaseContentSha256}</li>
          <li>Rubric {consultation.rubricVersion}</li>
        </ul>
      </section>

      <section className="mt-8 border-t border-space-200 pt-6">
        <h2 className="text-xl">Consent</h2>
        <p className="mt-2 text-sm text-space-700">
          Four separate decisions, each recorded with the wording version in force at the time.
          None of them is inferred from anything the caller said in the transcript below.
        </p>
        <ul className="mt-3 space-y-1">
          <ConsentRow label="Recording and transcription" consent={consultation.consent.recording} />
          <ConsentRow label="Summary delivery" consent={consultation.consent.summary} />
          <ConsentRow label="Implementation contact" consent={consultation.consent.contact} />
          <ConsentRow label="Marketing" consent={consultation.consent.marketing} />
        </ul>
      </section>

      <section className="mt-8 border-t border-space-200 pt-6">
        <h2 className="text-xl">Answers accepted</h2>
        <p className="mt-2 text-sm text-space-700">
          Only answers that exactly named a question the release published, with a value it offered
          for that question. Anything else refused the whole import rather than being interpreted.
        </p>
        <ul className="mt-3 space-y-1 text-sm">
          {Object.entries(consultation.normalizedAnswers).map(([key, value]) => (
            <li key={key}>
              <span className="font-mono">{key}</span>: {value}
            </li>
          ))}
        </ul>
      </section>

      <section className="mt-8 border-t border-space-200 pt-6">
        <h2 className="text-xl">Recommendation</h2>
        <p className="mt-3 text-sm text-space-700">
          {consultation.recommendationSessionId
            ? `Recorded as recommendation session ${consultation.recommendationSessionId}. The ranking itself lives in that session, produced by the same deterministic service the website finder uses.`
            : 'No recommendation session was produced for this call.'}
        </p>
      </section>

      <section className="mt-8 border-t border-space-200 pt-6">
        <h2 className="text-xl">Summary email</h2>
        <ul className="mt-3 space-y-1 text-sm text-space-700">
          <li>State: {consultation.emailState}</li>
          <li>Address held: {consultation.email ?? 'none'}</li>
        </ul>
        <p className="mt-2 text-sm text-space-700">
          A state other than &ldquo;sent&rdquo; means the provider did not confirm delivery. It is
          recorded as what it was rather than rounded up.
        </p>
      </section>

      {consultation.warnings.length > 0 ? (
        <section className="mt-8 border-t border-space-200 pt-6">
          <h2 className="text-xl">Warnings</h2>
          <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-space-700">
            {consultation.warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="mt-8 border-t border-space-200 pt-6">
        <h2 className="text-xl">Raw intake (private)</h2>
        <p className="mt-2 text-sm text-space-700">
          Kept privately, retained until {consultation.retentionExpiresAt.toISOString()} (
          {consultation.retentionStatus}). It is caller-supplied input, not evidence: nothing here
          can become a published claim.
        </p>
        {!consultation.consent.recording.granted ? (
          <p className="mt-2 text-sm text-space-700">
            This caller declined recording and transcription, so no transcript was ever written —
            only the confirmed answers above. What is blank below is blank because it was never
            stored, not because it failed to load.
          </p>
        ) : null}
        <dl className="mt-3 space-y-2 text-sm">
          <div>
            <dt className="font-medium">Phone number</dt>
            <dd className="text-space-700">{consultation.intake.phoneNumber ?? 'not held'}</dd>
          </div>
          <div>
            <dt className="font-medium">Duration (seconds)</dt>
            <dd className="text-space-700">{consultation.intake.durationSeconds ?? 'not held'}</dd>
          </div>
          <div>
            <dt className="font-medium">Transcript</dt>
            <dd className="whitespace-pre-wrap text-space-700">
              {consultation.intake.transcript ?? 'not held'}
            </dd>
          </div>
        </dl>
      </section>

      <section className="mt-8 border-t border-space-200 pt-6">
        <h2 className="text-xl">Retention</h2>
        <p className="mt-2 text-sm text-space-700">
          Status: {consultation.retentionStatus}. Due for redaction by{' '}
          {consultation.retentionExpiresAt.toISOString()}.
        </p>

        {consultation.retentionStatus === 'retained' ? (
          <>
            <p className="mt-2 max-w-2xl text-sm text-space-700">
              Redacting clears the transcript, the phone number, the call duration and any address
              held for this caller. It cannot be undone, and it is not a delete: the four consent
              decisions, the provenance of the record and the recommendation session it produced are
              kept, because a record of consent that can be erased is not a record of consent.
            </p>
            <div className="mt-4">
              <ActionForm
                action={redactConsultationAction}
                submitLabel="Redact this consultation"
                destructive
              >
                <input type="hidden" name="consultationId" value={consultation.id} />
                <label className="flex items-start gap-2 text-sm">
                  <input type="checkbox" name="confirm" required className="mt-1" />
                  <span className="text-space-700">
                    I understand this permanently clears what this caller said and cannot be undone.
                  </span>
                </label>
              </ActionForm>
            </div>
          </>
        ) : (
          <p className="mt-2 max-w-2xl text-sm text-space-700">
            This record has been {consultation.retentionStatus}. What the caller said is gone; what
            remains is the consent, provenance and recommendation audit above.
          </p>
        )}
      </section>
    </div>
  )
}
