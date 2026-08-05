/**
 * The conflict decision screen.
 *
 * Two sources disagree, so both claims are withheld from readers. This screen
 * puts the two side by side — statement, value, the excerpt each was drawn
 * from, the source that was captured, and how fresh each one still is — because
 * the decision is a comparison and nothing else.
 *
 * What it shows is decided in @/lib/evidence/conflict-review; this file is the
 * template. Two rules are enforced here as rules about rendering:
 *
 *   1. the form is shown only while the conflict is open, and the server action
 *      re-checks everything regardless, because a form that is not rendered is
 *      not a form that cannot be posted;
 *   2. the state token the view model computed is rendered into the form, so a
 *      decision taken against evidence that has since moved is refused by
 *      `resolveConflict` instead of applied to evidence nobody read.
 *
 * Neither side is presented as the likely winner. The page ends where the
 * reviewer's judgement begins.
 */
import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { z } from 'zod'
import {
  loadConflictReview,
  type ConflictReview,
  type ConflictReviewClaim,
} from '@/lib/evidence/conflict-review'
import { currentOperator } from '@/lib/session'
import { ActionForm } from '../../_components/action-form'
import { resolveConflictAction } from '../../actions'

export const dynamic = 'force-dynamic'
export const metadata = { robots: { index: false, follow: false } }

const FRESHNESS_LABEL = {
  fresh: 'Current',
  expiring: 'Re-verification due soon',
  expired: 'Past re-verification — already withheld from readers',
} as const

const SIDE_LABEL = { a: 'Side A', b: 'Side B' } as const

function ClaimCard({ claim }: { claim: ConflictReviewClaim }) {
  return (
    <article className="rounded-card border border-space-200 p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h3 className="text-lg">{SIDE_LABEL[claim.side]}</h3>
        <p className="font-mono text-xs text-space-600">{claim.id.slice(0, 8)}…</p>
      </div>

      <p className="mt-3 text-lg">{claim.statement}</p>
      {claim.value ? (
        <p className="mt-1 text-sm text-space-700">
          Value: <span className="font-mono">{claim.value}</span>
        </p>
      ) : null}

      <h4 className="mt-5 text-sm font-medium">What the source actually says</h4>
      <blockquote className="mt-2 border-l-2 border-space-300 pl-4 text-space-700">
        {claim.sourceExcerpt}
      </blockquote>

      <h4 className="mt-5 text-sm font-medium">Source</h4>
      {claim.source.host ? (
        <p className="mt-1 text-sm">
          <a
            href={claim.source.url}
            rel="noreferrer nofollow"
            target="_blank"
            className="underline"
          >
            {claim.source.title ?? claim.source.url}
          </a>{' '}
          <span className="text-space-600">({claim.source.host})</span>
        </p>
      ) : (
        <p className="mt-1 break-all text-sm text-space-700">
          {claim.source.url}{' '}
          <span className="text-space-600">
            — not a link this screen will follow.
          </span>
        </p>
      )}
      {claim.source.publisher ? (
        <p className="mt-1 text-sm text-space-600">{claim.source.publisher}</p>
      ) : null}
      <p className="mt-1 text-xs text-space-600">
        Captured {claim.source.capturedLabel}
      </p>
      <p className="mt-1 break-all font-mono text-xs text-space-600">
        {claim.source.contentSha256}
      </p>

      <dl className="mt-5 grid gap-x-8 gap-y-2 border-t border-space-200 pt-4 text-sm">
        <div className="flex justify-between gap-4">
          <dt className="text-space-600">Review state</dt>
          <dd>{claim.reviewState}</dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt className="text-space-600">Verified</dt>
          <dd>{claim.verifiedLabel}</dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt className="text-space-600">Re-verify by</dt>
          <dd>{claim.expiresLabel}</dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt className="text-space-600">Freshness</dt>
          <dd>{FRESHNESS_LABEL[claim.freshness]}</dd>
        </div>
        {claim.withdrawnLabel ? (
          <div className="flex justify-between gap-4">
            <dt className="text-space-600">Withdrawn</dt>
            <dd className="text-right">
              {claim.withdrawnLabel}
              {claim.withdrawnReason ? ` — ${claim.withdrawnReason}` : ''}
            </dd>
          </div>
        ) : null}
      </dl>
    </article>
  )
}

export default async function ConflictDecisionRoute({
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

  let review: ConflictReview | null
  try {
    review = await loadConflictReview(id)
  } catch (error) {
    console.error('[admin] conflict read failed', error)
    return (
      <div className="mx-auto max-w-3xl px-5 py-12">
        <h1 className="text-3xl">Conflict</h1>
        <p className="mt-6 rounded-card bg-space-100 p-5 text-sm text-space-700">
          This conflict could not be read from the database, so there is nothing to
          decide against. Nothing has been changed.
        </p>
      </div>
    )
  }

  if (!review) notFound()

  return (
    <div className="mx-auto max-w-6xl px-5 py-12">
      <Link href="/admin/conflicts/" className="text-sm underline">
        ← Open conflicts
      </Link>

      <header className="mt-4">
        <h1 className="text-3xl">
          {review.platform.name}: <span className="font-mono text-2xl">{review.attribute}</span>
        </h1>
        <p className="mt-2 max-w-2xl text-space-700">
          Signed in as {operator.email} ({operator.role}). Two captured sources disagree
          about this attribute, so both claims are withheld from readers until someone
          says which one the evidence supports.
        </p>
        <dl className="mt-6 grid gap-x-8 gap-y-2 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-space-600">Detected</dt>
            <dd>{review.detectedLabel}</dd>
          </div>
          <div>
            <dt className="text-space-600">Platform status</dt>
            <dd>{review.platform.status}</dd>
          </div>
        </dl>
      </header>

      <section className="mt-12 grid gap-6 lg:grid-cols-2">
        <ClaimCard claim={review.claimA} />
        <ClaimCard claim={review.claimB} />
      </section>

      {review.resolved ? (
        <section className="mt-12 border-t border-space-200 pt-8">
          <h2 className="text-xl">Already decided</h2>
          <p className="mt-2 max-w-2xl text-space-700">
            Decided on {review.resolved.atLabel}
            {review.resolved.byEmail ? ` by ${review.resolved.byEmail}` : ''}. A decision
            is not re-taken from this screen; the record above is what it was made
            against.
          </p>
          {review.resolved.resolution ? (
            <blockquote className="mt-4 max-w-2xl border-l-2 border-space-300 pl-4 text-space-700">
              {review.resolved.resolution}
            </blockquote>
          ) : null}
        </section>
      ) : (
        <section className="mt-12 border-t border-space-200 pt-8">
          <h2 className="text-xl">Decide</h2>
          <p className="mt-2 max-w-2xl text-space-700">
            Withdrawing a claim keeps it in the record with the reason you give — nothing
            is deleted. This decision does not approve the surviving claim and does not
            publish anything: it only stops the gate from withholding a claim that was
            already approved. If the evidence above changes before you submit, the
            decision is refused rather than applied.
          </p>

          <div className="mt-6 max-w-xl">
            <ActionForm action={resolveConflictAction} submitLabel="Record decision">
              <input type="hidden" name="conflictId" value={review.conflictId} />
              <input type="hidden" name="stateToken" value={review.stateToken} />

              <fieldset>
                <legend className="text-sm font-medium">What the evidence supports</legend>
                <div className="mt-3 space-y-3">
                  <label className="flex gap-3 text-sm">
                    <input
                      type="radio"
                      name="choice"
                      value="withdraw_b"
                      required
                      className="mt-1"
                    />
                    <span>
                      Side A is right — withdraw side B
                      <span className="block text-space-600">
                        {review.claimA.statement}
                      </span>
                    </span>
                  </label>
                  <label className="flex gap-3 text-sm">
                    <input type="radio" name="choice" value="withdraw_a" className="mt-1" />
                    <span>
                      Side B is right — withdraw side A
                      <span className="block text-space-600">
                        {review.claimB.statement}
                      </span>
                    </span>
                  </label>
                  <label className="flex gap-3 text-sm">
                    <input type="radio" name="choice" value="keep_both" className="mt-1" />
                    <span>
                      Both can stand — keep both
                      <span className="block text-space-600">
                        They describe different things, or the disagreement is not real.
                      </span>
                    </span>
                  </label>
                </div>
              </fieldset>

              <div>
                <label htmlFor="conflict-reason" className="block text-sm font-medium">
                  Reason for the decision
                </label>
                <p id="conflict-reason-hint" className="mt-1 text-sm text-space-600">
                  Required. It is recorded against your name and becomes the withdrawal
                  reason on the losing claim.
                </p>
                <textarea
                  id="conflict-reason"
                  name="reason"
                  required
                  minLength={3}
                  maxLength={2000}
                  rows={3}
                  aria-describedby="conflict-reason-hint"
                  className="mt-2 w-full rounded-md border border-space-300 px-3 py-2 text-sm"
                />
              </div>
            </ActionForm>
          </div>
        </section>
      )}
    </div>
  )
}
