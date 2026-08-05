/**
 * Preview, diff, and approval for one VoiceGenie knowledge release.
 *
 * This is the last thing a person reads before Persia is allowed to speak from
 * a release, so it shows the whole document — identity, every policy rule,
 * every fact with its source, every qualification question — plus a diff
 * against whatever is currently approved, not just a summary. The approve
 * form renders the exact `contentSha256` this page read into a hidden field;
 * @/lib/voice/knowledge.ts re-checks that digest, and the live evidence and
 * rubric behind it, before it lets approval take effect. See that module for
 * why.
 */
import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { z } from 'zod'
import { currentOperator } from '@/lib/session'
import { diffVoiceKnowledgeReleases } from '@/lib/voice/knowledge-release'
import { currentApprovedRelease, readVoiceKnowledgeRelease } from '@/lib/voice/knowledge'
import { ActionForm } from '../../_components/action-form'
import { approveVoiceKnowledgeReleaseAction } from '../actions'

export const dynamic = 'force-dynamic'
export const metadata = { robots: { index: false, follow: false } }

export default async function VoiceKnowledgeReleasePage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const operator = await currentOperator()
  if (!operator) redirect('/admin/sign-in/')

  const { id } = await params
  if (!z.uuid().safeParse(id).success) notFound()

  let stored: Awaited<ReturnType<typeof readVoiceKnowledgeRelease>>
  let approved: Awaited<ReturnType<typeof currentApprovedRelease>>
  try {
    ;[stored, approved] = await Promise.all([readVoiceKnowledgeRelease(id), currentApprovedRelease()])
  } catch (error) {
    console.error('[admin voice] release read failed', error)
    return (
      <div className="mx-auto max-w-3xl px-5 py-12">
        <h1 className="text-3xl">Knowledge release</h1>
        <p className="mt-6 rounded-card bg-space-100 p-5 text-sm text-space-700">
          This release could not be read from the database. Nothing has been approved or changed.
        </p>
      </div>
    )
  }

  if (!stored) notFound()

  const mayPublish = operator.role === 'operator'
  const comparingAgainst = stored.state === 'approved' ? null : (approved?.release ?? null)
  const diff = diffVoiceKnowledgeReleases(comparingAgainst, stored.release)
  const anyDiff =
    diff.factsAdded.length > 0 ||
    diff.factsRemoved.length > 0 ||
    diff.factsChanged.length > 0 ||
    diff.questionsChanged ||
    diff.policyChanged

  return (
    <div className="mx-auto max-w-4xl px-5 py-12">
      <Link href="/admin/voice/" className="text-sm underline">
        ← Knowledge releases
      </Link>

      <header className="mt-4">
        <h1 className="text-3xl">Release v{stored.version}</h1>
        <p className="mt-2 text-space-700">
          Signed in as {operator.email} ({operator.role}).
        </p>
        <dl className="mt-6 grid gap-x-8 gap-y-2 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-space-600">State</dt>
            <dd>{stored.state}</dd>
          </div>
          <div>
            <dt className="text-space-600">Content sha256</dt>
            <dd className="break-all font-mono text-xs">{stored.contentSha256}</dd>
          </div>
          <div>
            <dt className="text-space-600">Facts</dt>
            <dd>
              {stored.release.facts.length} · {stored.release.withheld.expired} withheld as past
              re-verification
            </dd>
          </div>
          <div>
            <dt className="text-space-600">Rubric</dt>
            <dd className="font-mono text-xs">{stored.rubricVersion}</dd>
          </div>
          {stored.approvedAt ? (
            <div>
              <dt className="text-space-600">Approved</dt>
              <dd>{stored.approvedAt.toISOString()}</dd>
            </div>
          ) : null}
        </dl>
      </header>

      <section className="mt-12 border-t border-space-200 pt-8">
        <h2 className="text-xl">Identity</h2>
        <p className="mt-3 rounded-card border border-space-200 p-5">{stored.release.identity}</p>
      </section>

      <section className="mt-12">
        <h2 className="text-xl">Policy</h2>
        <ul className="mt-4 space-y-3">
          {stored.release.policy.map((rule) => (
            <li key={rule.key} className="rounded-card border border-space-200 p-5">
              <p className="font-mono text-xs text-kinetic-700">{rule.key}</p>
              <p className="mt-2">{rule.text}</p>
            </li>
          ))}
        </ul>
      </section>

      <section className="mt-12">
        <h2 className="text-xl">Qualification questions ({stored.release.questions.length})</h2>
        <p className="mt-2 max-w-2xl text-space-700">
          Sourced from rubric {stored.rubricVersion}, in rubric order — never re-worded here.
        </p>
        <ul className="mt-4 space-y-3">
          {stored.release.questions.map((question) => (
            <li key={question.key} className="rounded-card border border-space-200 p-5">
              <p className="font-mono text-xs text-kinetic-700">{question.key}</p>
              <p className="mt-2">{question.label}</p>
              <p className="mt-1 text-xs text-space-600">
                Importance vocabulary: {question.importanceLevels.join(', ')}
              </p>
            </li>
          ))}
        </ul>
      </section>

      <section className="mt-12">
        <h2 className="text-xl">Facts ({stored.release.facts.length})</h2>
        <ul className="mt-4 space-y-5">
          {stored.release.facts.map((fact) => (
            <li key={fact.claimId} className="rounded-card border border-space-200 p-5">
              <p className="font-mono text-xs text-kinetic-700">
                {fact.platform.name} · {fact.attribute}
              </p>
              <p className="mt-2">{fact.statement}</p>
              <p className="mt-3 text-sm">
                <a href={fact.sourceUrl} rel="noreferrer nofollow" target="_blank" className="underline">
                  {fact.sourceUrl}
                </a>
              </p>
              <p className="mt-1 text-xs text-space-600">
                Verified {fact.verifiedAt.slice(0, 10)} · re-verify by {fact.expiresAt.slice(0, 10)}
              </p>
            </li>
          ))}
        </ul>
      </section>

      <section className="mt-12 border-t border-space-200 pt-8">
        <h2 className="text-xl">Difference from the currently approved release</h2>
        {!anyDiff ? (
          <p className="mt-3 text-space-600">
            {comparingAgainst
              ? 'Identical to the currently approved release.'
              : 'There is no currently approved release to compare against.'}
          </p>
        ) : (
          <ul className="mt-4 space-y-2 text-sm">
            {diff.factsAdded.length > 0 ? <li>{diff.factsAdded.length} fact(s) added</li> : null}
            {diff.factsRemoved.length > 0 ? <li>{diff.factsRemoved.length} fact(s) removed</li> : null}
            {diff.factsChanged.length > 0 ? <li>{diff.factsChanged.length} fact(s) changed</li> : null}
            {diff.questionsChanged ? <li>Qualification questions changed</li> : null}
            {diff.policyChanged ? <li>Policy changed</li> : null}
          </ul>
        )}
      </section>

      {stored.state === 'draft' && mayPublish ? (
        <section className="mt-12 border-t border-space-200 pt-8">
          <h2 className="text-xl">Approve</h2>
          <p className="mt-2 max-w-2xl text-space-700">
            Makes this the release an operator may export as a file for manual loading into
            VoiceGenie. Re-checked at the moment of approval: if the evidence or rubric behind it
            has moved since this page was read, approval is refused rather than approving stale
            evidence.
          </p>
          <div className="mt-6 max-w-xl">
            <ActionForm action={approveVoiceKnowledgeReleaseAction} submitLabel="Approve release">
              <input type="hidden" name="releaseId" value={stored.id} />
              <input type="hidden" name="expectedContentSha256" value={stored.contentSha256} />
              <div>
                <label htmlFor="approval-note" className="block text-sm font-medium">
                  Approval note (optional)
                </label>
                <textarea
                  id="approval-note"
                  name="note"
                  rows={2}
                  maxLength={2000}
                  className="mt-2 w-full rounded-md border border-space-300 px-3 py-2 text-sm"
                />
              </div>
            </ActionForm>
          </div>
        </section>
      ) : null}

      {stored.state === 'approved' ? (
        <section className="mt-12 border-t border-space-200 pt-8">
          <h2 className="text-xl">Export</h2>
          <p className="mt-2 max-w-2xl text-space-700">
            Downloads this release as a file. Loading it into VoiceGenie is a manual step outside
            this application.
          </p>
          <Link
            href={`/admin/voice/${stored.id}/export/`}
            className="mt-5 inline-block rounded-full bg-space-900 px-4 py-2 text-sm font-medium text-white hover:bg-space-700"
          >
            Export release file
          </Link>
        </section>
      ) : null}
    </div>
  )
}
