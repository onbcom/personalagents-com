/**
 * Where one Deep Research report is, and what may be done to it next.
 *
 * This is a status screen, not a reader. It answers "is this waiting, held,
 * answered, or dead" and shows the warnings and exceptions attached to it —
 * material a reviewer needs before trusting anything that came out of the
 * report. It deliberately does not render the report: the object keys, the
 * reference URL, and the normalized text are absent from the query that feeds
 * this page (src/lib/research/status.ts), so opening a status page is not a way
 * to read private research.
 *
 * The one exception is deliberate and narrow. A `manual` report with a live
 * packet shows the packet, because manual mode means an operator does the
 * extraction by hand and cannot do it without the brief. A `hermes_job` report
 * does not: its packet goes to `job_inputs`, which the Hermes profile reads
 * through the bridge (scripts/hermes-bridge.ts), and rendering it here would put
 * report text on a screen for a path that never needed it.
 *
 * Nothing on this page approves or publishes. Preparing a packet extracts
 * nothing; submitting a result stores it with `accepted` false. Every claim is
 * still approved one at a time, elsewhere.
 */
import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { currentOperator } from '@/lib/session'
import {
  abbreviateId,
  describeProcessingEligibility,
  describeReportIdentity,
  describeReportProgress,
  readOutstandingPacket,
  readResearchReportStatus,
  type ProcessingEligibility,
  type ReportIdentity,
} from '@/lib/research/status'
import { buildSubmissionTemplate } from '@/lib/research/processing'
import { ActionForm } from '../../_components/action-form'
import { prepareReportPacketAction, submitResearchResultAction } from '../actions'

export const dynamic = 'force-dynamic'
export const metadata = { robots: { index: false, follow: false } }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const LABEL = 'block text-sm font-medium text-space-800'
const INPUT =
  'mt-1 w-full rounded-lg border border-space-300 bg-white px-3 py-2 text-sm text-space-900'

function stamp(value: Date | null): string {
  if (!value) return '—'
  return new Date(value).toISOString().slice(0, 16).replace('T', ' ') + 'Z'
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-space-600">{label}</dt>
      <dd className="mt-0.5">{children}</dd>
    </div>
  )
}

function Notices({ title, items, tone }: { title: string; items: string[]; tone: 'warn' | 'stop' }) {
  if (items.length === 0) return null
  return (
    <section className="mt-10">
      <h2 className="text-xl">
        {title} ({items.length})
      </h2>
      <ul
        className={`mt-4 space-y-3 rounded-card p-5 text-sm ${
          tone === 'stop' ? 'bg-space-100 text-red-800' : 'bg-space-100 text-space-700'
        }`}
      >
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </section>
  )
}

/**
 * Whether this report is the one that counts for its research run, and what
 * follows from that.
 *
 * It is placed above everything else on the page because it outranks
 * everything else on the page: a held or replaced report can read "Result
 * ingested" and have a full set of findings, none of which may be used. The
 * eligibility lines say so in the same words the core will use when it refuses,
 * so an operator who reads this and then tries anyway is told the same thing
 * twice rather than something new.
 *
 * The extraction lines come from `describeProcessingEligibility` rather than
 * from the identity flag alone. Identity answers whether the report may ever be
 * extracted from; the job — attempts, status, lease — answers whether it may be
 * now, and they are different questions. Answering the second from the first
 * would put "may be processed: yes" under a header saying the job is dead and
 * will not be retried.
 *
 * Read-only, deliberately. Resolving a hold or reversing a replacement is a
 * decision with consequences for published evidence, and there is no button
 * here that takes one.
 */
function Identity({
  identity,
  eligibility,
}: {
  identity: ReportIdentity
  eligibility: ProcessingEligibility
}) {
  const supersededBy = abbreviateId(identity.supersededByReportId)
  const replaces = abbreviateId(identity.replacesReportId)

  return (
    <section className="mt-10">
      <h2 className="text-xl">Identity</h2>
      <div
        className={`mt-4 rounded-card p-5 text-sm ${
          identity.blocked ? 'bg-space-100 text-red-800' : 'bg-space-100 text-space-700'
        }`}
      >
        <p className="font-medium">
          {identity.label}
          {identity.blocked ? ' — blocked' : ''}
        </p>
        <p className="mt-2">{identity.detail}</p>
        {identity.blockedReason ? <p className="mt-3">{identity.blockedReason}</p> : null}
      </div>

      <dl className="mt-6 grid gap-x-8 gap-y-4 text-sm sm:grid-cols-2">
        <Field label="Identity resolution">
          <code className="font-mono text-xs">{identity.resolution}</code>
        </Field>
        <Field label="Research run">
          <code className="break-all font-mono text-xs">{identity.researchRunId}</code>
        </Field>
        <Field label="Identity permits extraction">{eligibility.identityAnswer}</Field>
        <Field label="Can be prepared now">{eligibility.preparationAnswer}</Field>
        <Field label="May be reviewed or published">
          {identity.eligibleForReview
            ? 'Yes — findings from it can be reviewed one at a time.'
            : 'No — no result, claim or publication may be sourced to it.'}
        </Field>
        <Field label="Content digest">
          <code className="font-mono text-xs">{identity.contentDigestShort}</code>
        </Field>
        <Field label="Packet digest">
          <code className="font-mono text-xs">{identity.packetDigestShort ?? '—'}</code>
        </Field>
        <Field label="Replaced by">
          {supersededBy ? (
            <>
              <Link
                href={`/admin/research/${identity.supersededByReportId}/`}
                className="font-mono text-xs underline"
              >
                {supersededBy}
              </Link>
              <span className="text-space-600"> · {stamp(identity.supersededAt)}</span>
            </>
          ) : (
            'Not replaced — this is the current report for its run.'
          )}
        </Field>
        <Field label="Replaces">
          {replaces ? (
            <Link
              href={`/admin/research/${identity.replacesReportId}/`}
              className="font-mono text-xs underline"
            >
              {replaces}
            </Link>
          ) : (
            'Nothing — this is the run’s first report.'
          )}
        </Field>
      </dl>
    </section>
  )
}

export default async function ResearchReportStatusPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const operator = await currentOperator()
  if (!operator) redirect('/admin/sign-in/')

  const { id } = await params
  if (!UUID.test(id)) notFound()

  let report: Awaited<ReturnType<typeof readResearchReportStatus>> = null
  try {
    report = await readResearchReportStatus(id)
  } catch (error) {
    // The operator reading this is the person who would fix an unreachable
    // database, so say so rather than rendering an error boundary.
    console.error('[admin] research report read failed', error)
    return (
      <div className="mx-auto max-w-3xl px-5 py-12">
        <p className="rounded-card bg-space-100 p-5 text-sm text-space-700">
          The report could not be read from the database.
        </p>
      </div>
    )
  }

  if (!report) notFound()

  const progress = describeReportProgress({
    intakeState: report.intakeState,
    jobStatus: report.jobStatus,
    attempts: report.attempts,
    maxAttempts: report.maxAttempts,
    leaseExpiresAt: report.leaseExpiresAt,
    packetSha256: report.packetSha256,
    packetPreparedAt: report.packetPreparedAt,
    supersededAt: report.supersededAt,
  })

  const identity = describeReportIdentity({
    intakeState: report.intakeState,
    quarantineReason: report.quarantineReason,
    identityWarnings: report.identityWarnings,
    supersededByReportId: report.supersededByReportId,
    supersededAt: report.supersededAt,
    replacesReportId: report.replacesReportId,
    researchRunId: report.researchRunId,
    contentSha256: report.contentSha256,
    packetSha256: report.packetSha256,
  })

  const eligibility = describeProcessingEligibility(identity, progress)

  // The packet is only read back for the path that needs it, and only when it is
  // still answerable. A hermes_job packet is not rendered at all.
  const packet =
    report.processingMode === 'manual' && progress.canSubmit && report.packetSha256
      ? await readOutstandingPacket({
          jobId: report.jobId,
          packetSha256: report.packetSha256,
        }).catch(() => null)
      : null

  const submissionTemplate = packet
    ? buildSubmissionTemplate({
        packetSha256: report.packetSha256 as string,
        jobId: report.jobId,
        reportId: report.id,
        resultTemplate: packet.returnTemplate,
      })
    : null

  return (
    <div className="mx-auto max-w-4xl px-5 py-12">
      <header>
        <p className="font-mono text-xs text-space-600">
          <Link href="/admin/" className="underline">
            Review queue
          </Link>{' '}
          / research / {report.id.slice(0, 8)}…
        </p>
        <h1 className="mt-3 text-3xl">
          {report.platformName} <span className="text-space-600">· {report.reportDate}</span>
        </h1>
        <p className="mt-3 text-space-700">
          {progress.label}. {progress.detail}
        </p>
      </header>

      <Identity identity={identity} eligibility={eligibility} />

      <section className="mt-12">
        <h2 className="text-xl">Report</h2>
        <dl className="mt-4 grid gap-x-8 gap-y-4 text-sm sm:grid-cols-2">
          <Field label="Platform">
            <code className="font-mono text-xs">{report.platformSlug}</code>
          </Field>
          <Field label="Processing mode">
            <code className="font-mono text-xs">{report.processingMode}</code>
          </Field>
          <Field label="Intake state">
            <code className="font-mono text-xs">{report.intakeState}</code>
          </Field>
          <Field label="Extraction status">
            <code className="font-mono text-xs">{report.extractionStatus ?? '—'}</code>
          </Field>
          <Field label="Prompt version">
            <code className="font-mono text-xs">{report.promptVersion}</code>
          </Field>
          <Field label="Research run">
            <code className="break-all font-mono text-xs">{report.researchRunId}</code>
          </Field>
          <Field label="Stored bytes">
            {report.byteSize.toLocaleString('en-US')} · {report.citationCount} citation(s)
          </Field>
          <Field label="Completeness marker">
            {report.completenessMarkerPresent ? 'present' : 'MISSING — may be truncated'}
          </Field>
          <Field label="Content sha256">
            <span className="break-all font-mono text-xs">{report.contentSha256}</span>
          </Field>
          <Field label="Retrieved text sha256">
            <span className="break-all font-mono text-xs">
              {report.normalizedSha256 ?? 'not yet retrieved'}
            </span>
          </Field>
        </dl>
      </section>

      <section className="mt-12">
        <h2 className="text-xl">Job</h2>
        <dl className="mt-4 grid gap-x-8 gap-y-4 text-sm sm:grid-cols-2">
          <Field label="Job status">
            <code className="font-mono text-xs">{report.jobStatus}</code>
          </Field>
          <Field label="Attempts">
            {progress.attemptsUsed} of {report.maxAttempts} used ·{' '}
            {progress.attemptsRemaining} left
          </Field>
          <Field label="Lease expires">
            {stamp(progress.leaseExpiresAt)}{' '}
            {progress.leaseExpiresAt ? (progress.leaseLive ? '(live)' : '(lapsed)') : ''}
          </Field>
          <Field label="Next attempt not before">{stamp(report.runAfter)}</Field>
          <Field label="Packet">
            {report.packetSha256 ? (
              <span className="break-all font-mono text-xs">
                {report.packetVersion} · {report.packetSha256}
              </span>
            ) : (
              'none prepared'
            )}
          </Field>
          <Field label="Packet answerable until">
            {stamp(progress.packetExpiresAt)}{' '}
            {progress.packetExpiresAt ? (progress.packetLive ? '(live)' : '(expired)') : ''}
          </Field>
        </dl>

        {report.failureReason ? (
          <p className="mt-6 whitespace-pre-wrap rounded-card bg-space-100 p-5 text-sm text-space-700">
            <span className="text-space-600">Failure reason: </span>
            {report.failureReason}
          </p>
        ) : null}
        {report.lastError ? (
          <p className="mt-4 whitespace-pre-wrap rounded-card bg-space-100 p-5 text-sm text-space-700">
            <span className="text-space-600">Last job error: </span>
            {report.lastError}
          </p>
        ) : null}
      </section>

      <Notices
        title="Raised while resolving this report’s identity"
        items={identity.warnings}
        tone={identity.blocked ? 'stop' : 'warn'}
      />
      <Notices title="Held for repair" items={report.ingestionExceptions} tone="stop" />
      <Notices title="Packet warnings" items={report.packetWarnings} tone="warn" />
      <Notices title="Warnings carried with the result" items={report.ingestionWarnings} tone="warn" />

      <section className="mt-12">
        <h2 className="text-xl">Submitted results ({report.results.length})</h2>
        {report.results.length === 0 ? (
          <p className="mt-4 text-space-600">Nothing submitted yet.</p>
        ) : (
          <ul className="mt-4 space-y-px overflow-hidden rounded-card border border-space-200 bg-space-200">
            {report.results.map((result) => (
              <li
                key={result.id}
                className="flex flex-wrap items-baseline justify-between gap-3 bg-white p-4 text-sm"
              >
                <div>
                  <Link href={`/admin/results/${result.id}/`} className="underline">
                    v{result.version}
                  </Link>{' '}
                  <span className="text-space-600">
                    via {result.submittedVia} · {result.submittedBy} ·{' '}
                    {result.accepted ? 'accepted' : 'not accepted'}
                  </span>
                  {result.rejectionReason ? (
                    <p className="mt-1 whitespace-pre-wrap text-space-700">
                      {result.rejectionReason}
                    </p>
                  ) : null}
                </div>
                <time className="font-mono text-xs text-space-600">
                  {stamp(result.createdAt)}
                </time>
              </li>
            ))}
          </ul>
        )}
      </section>

      {progress.canPrepare ? (
        <section className="mt-12 border-t border-space-200 pt-8">
          <h2 className="text-xl">Prepare the packet</h2>
          <p className="mt-2 max-w-2xl text-space-700">
            Leases the job, captures a snapshot behind every cited URL, and builds the
            packet. This spends one of the {report.maxAttempts} attempts and makes
            outbound requests to the cited pages. It calls no model and extracts
            nothing.
          </p>
          <div className="mt-4">
            <ActionForm action={prepareReportPacketAction} submitLabel="Prepare the packet">
              <input type="hidden" name="reportId" value={report.id} />
            </ActionForm>
          </div>
        </section>
      ) : null}

      {report.processingMode === 'hermes_job' && progress.canSubmit ? (
        <section className="mt-12 border-t border-space-200 pt-8">
          <h2 className="text-xl">Hermes handoff</h2>
          <p className="mt-2 max-w-2xl text-space-700">
            This report is in <code className="font-mono text-sm">hermes_job</code> mode.
            Its packet is in <code className="font-mono text-sm">job_inputs</code>, which
            the Hermes CEO profile reads under its own database role. Use the bridge —{' '}
            <code className="font-mono text-sm">pnpm hermes lease</code> and{' '}
            <code className="font-mono text-sm">pnpm hermes submit</code> — rather than
            this screen; the packet is not rendered here because that path does not need
            it on a web page.
          </p>
        </section>
      ) : null}

      {packet && submissionTemplate ? (
        <>
          <section className="mt-12 border-t border-space-200 pt-8">
            <h2 className="text-xl">The packet</h2>
            <p className="mt-2 max-w-2xl text-space-700">
              Everything the extraction needs, and nothing outside it. Copy it below or{' '}
              <Link href={`/admin/research/${report.id}/packet/`} className="underline">
                download it
              </Link>
              . It is private research material: it is not published, and it should not
              be pasted anywhere it would be retained.
            </p>
            <label className={`${LABEL} mt-5`} htmlFor="packetJson">
              Packet JSON (select all, copy)
            </label>
            <textarea
              id="packetJson"
              readOnly
              rows={14}
              value={JSON.stringify(packet, null, 2)}
              className={`${INPUT} font-mono text-xs`}
            />
          </section>

          <section className="mt-12">
            <h2 className="text-xl">Return the result</h2>
            <p className="mt-2 max-w-2xl text-space-700">
              Fill in the <code className="font-mono text-sm">result</code> object of the
              template and submit the whole thing. Leave the envelope alone — it names the
              packet this answers, which is what stops a result extracted against an older
              packet from being mistaken for a current one. A finding sourced to a URL with
              no captured snapshot sends the whole result back for repair.
            </p>
            <label className={`${LABEL} mt-5`} htmlFor="templateJson">
              Submission template (select all, copy)
            </label>
            <textarea
              id="templateJson"
              readOnly
              rows={12}
              value={submissionTemplate}
              className={`${INPUT} font-mono text-xs`}
            />

            <div className="mt-6 rounded-card border border-space-200 bg-white p-6">
              <ActionForm action={submitResearchResultAction} submitLabel="Submit the result">
                <div>
                  <label className={LABEL} htmlFor="submission">
                    Completed submission
                  </label>
                  <textarea
                    id="submission"
                    name="submission"
                    rows={12}
                    placeholder="Paste the completed submission JSON."
                    className={`${INPUT} font-mono text-xs`}
                  />
                </div>
                <div>
                  <label className={LABEL} htmlFor="submissionFile">
                    …or attach the file
                  </label>
                  <input
                    id="submissionFile"
                    name="submissionFile"
                    type="file"
                    accept=".json,application/json"
                    className={INPUT}
                  />
                  <p className="mt-1 text-xs text-space-600">
                    A file takes precedence over pasted text. Nothing is approved or
                    published by submitting.
                  </p>
                </div>
              </ActionForm>
            </div>
          </section>
        </>
      ) : null}
    </div>
  )
}
