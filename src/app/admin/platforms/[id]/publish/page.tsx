/**
 * The publication review screen.
 *
 * This is the last thing a person sees before a profile becomes public, so it
 * shows the draft in full — including the facts that will be withheld from
 * readers, which is the difference between reviewing a document and reviewing
 * the page it will produce.
 *
 * Everything it decides lives in @/lib/profile/publish-review; this file is the
 * template. The one rule enforced here is a rule about rendering: the publish
 * form is shown only to an operator, and the server action checks the role
 * again regardless, because a form that is not rendered is not a form that
 * cannot be posted.
 */
import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { z } from 'zod'
import { currentOperator } from '@/lib/session'
import {
  loadPublishReview,
  publishConfirmationHint,
  type PublishReviewPage,
} from '@/lib/profile/publish-review'
import { ActionForm } from '../../../_components/action-form'
import {
  createProfileRevisionAction,
  publishProfileRevisionAction,
  rollbackProfileAction,
} from '../../../actions'

export const dynamic = 'force-dynamic'
export const metadata = { robots: { index: false, follow: false } }

const FRESHNESS_LABEL = {
  fresh: 'Current',
  expiring: 'Re-verification due soon',
  expired: 'Past re-verification — withheld from readers',
} as const

export default async function PublishReviewRoute({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const operator = await currentOperator()
  if (!operator) redirect('/admin/sign-in/')

  const { id } = await params
  // Answered without a database round trip, and without handing a malformed
  // value to a uuid column.
  if (!z.uuid().safeParse(id).success) notFound()

  let review: PublishReviewPage | null
  try {
    review = await loadPublishReview(id)
  } catch (error) {
    console.error('[admin] publish review read failed', error)
    return (
      <div className="mx-auto max-w-3xl px-5 py-12">
        <h1 className="text-3xl">Publication review</h1>
        <p className="mt-6 rounded-card bg-space-100 p-5 text-sm text-space-700">
          This platform could not be read from the database, so there is nothing to
          approve. Nothing has been published.
        </p>
      </div>
    )
  }

  if (!review) notFound()

  const { platform, draft, draftIssues, active } = review
  const mayPublish = operator.role === 'operator'

  return (
    <div className="mx-auto max-w-4xl px-5 py-12">
      <Link href="/admin/" className="text-sm underline">
        ← Review queue
      </Link>

      <header className="mt-4">
        <h1 className="text-3xl">Publish {platform.name}</h1>
        <p className="mt-2 text-space-700">
          Signed in as {operator.email} ({operator.role}). Approving a revision is what
          puts a page on the public web.
        </p>
        <dl className="mt-6 grid gap-x-8 gap-y-2 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-space-600">Platform status</dt>
            <dd>
              {platform.status}
              {platform.withdrawnAt ? ' (withdrawn)' : ''}
            </dd>
          </div>
          <div>
            <dt className="text-space-600">Public path</dt>
            <dd className="font-mono text-xs">/agents/{platform.slug}/</dd>
          </div>
          <div>
            <dt className="text-space-600">Currently live</dt>
            <dd>
              {active
                ? `revision ${active.revisionId.slice(0, 8)}… since ${active.publishedLabel}`
                : 'nothing — this platform has no public profile yet'}
            </dd>
          </div>
        </dl>
      </header>

      {platform.status !== 'published' || platform.withdrawnAt ? (
        <p className="mt-8 rounded-card border border-space-300 bg-space-100 p-5 text-sm text-space-700">
          This platform is <strong>{platform.status}</strong>, so no profile of it may be
          published. Publication will be refused until the platform status is set to
          published.
        </p>
      ) : null}

      {/* ------------------------------------------------------------------ */}
      {/* Building a draft                                                    */}
      {/* ------------------------------------------------------------------ */}

      <section className="mt-12 border-t border-space-200 pt-8">
        <h2 className="text-xl">Build a draft from the approved claims</h2>
        <p className="mt-2 max-w-2xl text-space-700">
          A draft freezes the approved claim set as it stands right now and records its
          digest. Building one publishes nothing. If the evidence changes afterwards, the
          digest will no longer match and publication will be refused rather than shipping
          a document that was true an hour ago.
        </p>
        {mayPublish ? (
          <div className="mt-5">
            <ActionForm action={createProfileRevisionAction} submitLabel="Build draft revision">
              <input type="hidden" name="platformId" value={platform.id} />
            </ActionForm>
          </div>
        ) : (
          <p className="mt-5 text-sm text-space-600">
            Building and approving revisions requires the operator role.
          </p>
        )}
      </section>

      {/* ------------------------------------------------------------------ */}
      {/* The draft under review                                              */}
      {/* ------------------------------------------------------------------ */}

      {draftIssues ? (
        <section className="mt-12 border-t border-space-200 pt-8">
          <h2 className="text-xl">The newest draft cannot be shown</h2>
          <p className="mt-2 max-w-2xl text-space-700">
            Its stored document no longer satisfies the profile schema. It is not rendered
            partially, because a fact that has lost the source behind it is an unsupported
            statement, not a formatting problem. Build a new draft.
          </p>
          <ul className="mt-4 list-disc pl-5 font-mono text-xs text-space-700">
            {draftIssues.map((issue) => (
              <li key={issue}>{issue}</li>
            ))}
          </ul>
        </section>
      ) : null}

      {!draft ? (
        !draftIssues ? (
          <p className="mt-12 rounded-card bg-space-100 p-5 text-sm text-space-700">
            There is no draft revision waiting. Build one above to review it.
          </p>
        ) : null
      ) : (
        <>
          <section className="mt-16 border-t border-space-200 pt-8">
            <h2 className="text-xl">Draft revision</h2>
            <dl className="mt-4 grid gap-x-8 gap-y-2 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-space-600">Built</dt>
                <dd>{draft.builtLabel}</dd>
              </div>
              <div>
                <dt className="text-space-600">Claim set sha256</dt>
                <dd className="break-all font-mono text-xs">{draft.claimSetSha256}</dd>
              </div>
              <div>
                <dt className="text-space-600">Facts in this revision</dt>
                <dd>
                  {draft.factCount} · {draft.publishableFactCount} would appear on the page
                  today
                </dd>
              </div>
              <div>
                <dt className="text-space-600">Freshness</dt>
                <dd>
                  {draft.freshness.fresh} current · {draft.freshness.expiring} due soon ·{' '}
                  {draft.freshness.expired} past re-verification
                </dd>
              </div>
              <div>
                <dt className="text-space-600">Withheld by the gate</dt>
                <dd>
                  {draft.withheld.conflicted} over a source disagreement ·{' '}
                  {draft.withheld.expired} expired
                </dd>
              </div>
            </dl>

            {draft.warnings.length > 0 ? (
              <ul className="mt-6 space-y-3">
                {draft.warnings.map((warning) => (
                  <li
                    key={warning}
                    className="rounded-card border border-space-300 bg-space-100 p-5 text-sm text-space-700"
                  >
                    {warning}
                  </li>
                ))}
              </ul>
            ) : null}
          </section>

          <section className="mt-16">
            <h2 className="text-xl">What this revision will say</h2>
            <p className="mt-2 max-w-2xl text-space-700">
              Every section is listed, including the ones no approved claim answers. A
              fact marked past re-verification is frozen into the revision but withheld
              from readers until it is confirmed against its source again.
            </p>

            <div className="mt-8 space-y-10">
              {draft.sections.map((section) => (
                <article key={section.key}>
                  <h3 className="text-lg">{section.title}</h3>
                  {!section.hasFacts ? (
                    <p className="mt-2 text-space-600">{section.unknownText}</p>
                  ) : (
                    <ul className="mt-4 space-y-5">
                      {section.facts.map((fact) => (
                        <li
                          key={fact.claimId}
                          className="rounded-card border border-space-200 p-5"
                        >
                          <p className="font-mono text-xs text-kinetic-700">{fact.label}</p>
                          <p className="mt-2">{fact.statement}</p>
                          {fact.value ? (
                            <p className="mt-1 text-sm text-space-700">
                              Value: <span className="font-mono">{fact.value}</span>
                            </p>
                          ) : null}
                          <p className="mt-3 text-sm">
                            <a
                              href={fact.sourceUrl}
                              rel="noreferrer nofollow"
                              target="_blank"
                              className="underline"
                            >
                              {fact.sourceTitle ?? fact.sourceUrl}
                            </a>{' '}
                            <span className="text-space-600">({fact.sourceHost})</span>
                          </p>
                          <p className="mt-1 text-xs text-space-600">
                            Verified {fact.verifiedLabel} · re-verify by {fact.expiresLabel}{' '}
                            · {FRESHNESS_LABEL[fact.freshness]}
                          </p>
                        </li>
                      ))}
                    </ul>
                  )}
                </article>
              ))}
            </div>
          </section>

          <section className="mt-16">
            <h2 className="text-xl">Sources ({draft.sources.length})</h2>
            <p className="mt-2 max-w-2xl text-space-700">
              Each was captured and hashed before any claim was allowed to cite it. Follow
              them; the digest is what makes &ldquo;this is the page we read&rdquo; a
              checkable statement.
            </p>
            <div className="table-scroll mt-6">
              <table className="w-full border-collapse text-sm">
                <thead>
                  <tr className="border-b border-space-200 text-left">
                    <th scope="col" className="py-2 pr-4 font-medium">
                      Source
                    </th>
                    <th scope="col" className="py-2 pr-4 font-medium">
                      Captured
                    </th>
                    <th scope="col" className="py-2 pr-4 font-medium">
                      Claims
                    </th>
                    <th scope="col" className="py-2 font-medium">
                      Content sha256
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {draft.sources.map((source) => (
                    <tr key={source.url} className="border-b border-space-200 align-top">
                      <td className="py-2 pr-4">
                        <a
                          href={source.url}
                          rel="noreferrer nofollow"
                          target="_blank"
                          className="underline"
                        >
                          {source.title ?? source.host}
                        </a>
                        {source.publisher ? (
                          <span className="text-space-600"> · {source.publisher}</span>
                        ) : null}
                      </td>
                      <td className="py-2 pr-4">{source.capturedLabel}</td>
                      <td className="py-2 pr-4">{source.claimCount}</td>
                      <td className="py-2 break-all font-mono text-xs text-space-600">
                        {source.contentSha256.slice(0, 24)}…
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* -------------------------------------------------------------- */}
          {/* Approval                                                        */}
          {/* -------------------------------------------------------------- */}

          {mayPublish ? (
            <section className="mt-16 border-t border-space-200 pt-8">
              <h2 className="text-xl">Approve and publish</h2>
              <p className="mt-2 max-w-2xl text-space-700">
                This makes the revision above the version the public sees at{' '}
                <span className="font-mono text-sm">{draft.publicPath}</span>. The claim
                set is re-checked at the moment of publication: if the evidence has moved
                since this draft was built, publication is refused and nothing changes.
              </p>

              <div className="mt-6 max-w-xl">
                <ActionForm action={publishProfileRevisionAction} submitLabel="Publish revision">
                  <input type="hidden" name="revisionId" value={draft.revisionId} />

                  <div>
                    <label htmlFor="publish-note" className="block text-sm font-medium">
                      Approval note (optional)
                    </label>
                    <p id="publish-note-hint" className="mt-1 text-sm text-space-600">
                      Recorded in the audit log against your name.
                    </p>
                    <textarea
                      id="publish-note"
                      name="note"
                      rows={2}
                      maxLength={2000}
                      aria-describedby="publish-note-hint"
                      className="mt-2 w-full rounded-md border border-space-300 px-3 py-2 text-sm"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="publish-confirmation"
                      className="block text-sm font-medium"
                    >
                      Confirm publication
                    </label>
                    <p id="publish-confirmation-hint" className="mt-1 text-sm text-space-600">
                      {publishConfirmationHint(draft.platformSlug)}
                    </p>
                    <input
                      id="publish-confirmation"
                      name="confirmation"
                      type="text"
                      required
                      autoComplete="off"
                      spellCheck={false}
                      maxLength={200}
                      aria-describedby="publish-confirmation-hint"
                      className="mt-2 w-full rounded-md border border-space-300 px-3 py-2 font-mono text-sm"
                    />
                  </div>
                </ActionForm>
              </div>
            </section>
          ) : null}
        </>
      )}

      {/* ------------------------------------------------------------------ */}
      {/* Reversal                                                            */}
      {/* ------------------------------------------------------------------ */}

      {mayPublish && active ? (
        <section className="mt-16 border-t border-space-200 pt-8">
          <h2 className="text-xl">Roll back</h2>
          <p className="mt-2 max-w-2xl text-space-700">
            {active.hasPredecessor
              ? 'Returns the public page to the revision this one replaced. The predecessor is restored as it was, not rebuilt from current evidence — “put it back” has to mean the document that was there. Nothing is deleted.'
              : 'This is the first published revision, so there is no earlier profile to return to. Withdraw the platform instead.'}
          </p>

          {active.hasPredecessor ? (
            <div className="mt-6 max-w-xl">
              <ActionForm action={rollbackProfileAction} submitLabel="Roll back" destructive>
                <input type="hidden" name="platformId" value={platform.id} />
                <div>
                  <label htmlFor="rollback-reason" className="block text-sm font-medium">
                    Reason for the reversal
                  </label>
                  <p id="rollback-reason-hint" className="mt-1 text-sm text-space-600">
                    Required. The corrections record has to be able to say why the site
                    stopped saying something.
                  </p>
                  <textarea
                    id="rollback-reason"
                    name="reason"
                    required
                    minLength={3}
                    maxLength={2000}
                    rows={3}
                    aria-describedby="rollback-reason-hint"
                    className="mt-2 w-full rounded-md border border-space-300 px-3 py-2 text-sm"
                  />
                </div>
              </ActionForm>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  )
}
