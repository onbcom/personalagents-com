import type { Metadata } from 'next'
import Link from 'next/link'
import { PageHeader, EvidenceNotice } from '@/components/page-header'
import { correctionsSummary, loadCorrections } from '@/lib/profile/corrections'

/**
 * The record is read per request. A cached corrections page is a page that can
 * keep asserting an old answer to "what have you got wrong", which is the one
 * question this site may not answer out of date.
 */
export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: 'Corrections policy | PersonalAgents.com',
  description:
    'How to report an error on this site, what happens to a claim once it is challenged, and why corrections are logged rather than silently edited.',
  alternates: { canonical: '/corrections/' },
}

const STEPS = [
  {
    term: 'A claim is reported',
    detail:
      'Anyone — a reader, a vendor, a competitor — can flag a published claim as wrong, outdated, or unsupported. The report is logged against the specific claim, not the page it appears on.',
  },
  {
    term: 'The claim is withdrawn first',
    detail:
      'A challenged claim is pulled from public view before it is investigated. The default while something is in question is to say less, not to keep publishing it pending review.',
  },
  {
    term: 'The claim is investigated second',
    detail:
      'Once withdrawn, the underlying source is re-checked. The claim is either re-verified and republished with a new verification date, corrected, or retired permanently.',
  },
  {
    term: 'The correction is logged',
    detail:
      'What changed, when, and why is recorded rather than quietly edited into the page. A claim that was wrong does not disappear from the record — it is marked as corrected.',
  },
] as const

const TONE_STYLE = {
  none: 'border-space-200 bg-white',
  some: 'border-kinetic-400 bg-white',
  unavailable: 'border-space-300 bg-space-100',
} as const

export default async function CorrectionsPage() {
  const trail = await loadCorrections()
  const summary = correctionsSummary(trail)

  return (
    <>
      <PageHeader
        eyebrow="Trust"
        title="Corrections policy"
        standfirst="Every published claim can be wrong. What matters is what happens next: the claim comes down first, gets checked second, and the correction is on the record either way."
      />

      <div className="mx-auto max-w-6xl px-5 py-16 lg:py-20">
        <div className="grid gap-12 lg:grid-cols-12">
          <div className="lg:col-span-7">
            <h2 className="text-2xl sm:text-3xl">How a correction happens</h2>
            <dl className="mt-8 space-y-8">
              {STEPS.map((step, index) => (
                <div key={step.term} className="border-l-2 border-kinetic-400 pl-6">
                  <span className="font-mono text-xs uppercase tracking-[0.16em] text-space-500">
                    {String(index + 1).padStart(2, '0')}
                  </span>
                  <dt className="mt-1 text-lg font-medium text-space-900">
                    {step.term}
                  </dt>
                  <dd className="mt-2 text-space-700">{step.detail}</dd>
                </div>
              ))}
            </dl>

            <section className="mt-16">
              <h2 className="text-2xl sm:text-3xl">
                What we already got wrong
              </h2>
              <div className="mt-4 space-y-4 text-space-700">
                <p>
                  An earlier version of this site published platform
                  rankings, ratings, and claims of independent testing that
                  had no verified evidence behind them. Those statements
                  have been withdrawn, not reworded.
                </p>
                <p>
                  That withdrawal is itself the first entry in this site&rsquo;s
                  corrections record, not a fact we would rather leave
                  unmentioned. The point of this page is that mistakes —
                  including large ones — get written down, not tidied away.
                </p>
                <Link
                  href="/methodology/"
                  className="inline-block font-medium text-kinetic-700 underline underline-offset-4 hover:text-kinetic-800"
                >
                  Read the verification method this replaced it with
                </Link>
              </div>
            </section>
          </div>

          <div className="lg:col-span-5">
            <EvidenceNotice>
              <p>
                The record below is generated from the published versions
                themselves, not maintained by hand. A version this site
                served and no longer serves appears there whether or not
                anyone remembers to write it down.
              </p>
            </EvidenceNotice>

            <div className="mt-6 rounded-card border border-space-200 bg-white p-7">
              <h2 className="font-mono text-xs uppercase tracking-[0.16em] text-space-500">
                Report an error
              </h2>
              <p className="mt-4 text-space-700">
                If something on this site is wrong, tell us which claim and
                why. Include a link or reference to the source you believe
                contradicts it if you have one.
              </p>
              <a
                href="mailto:corrections@personalagents.com"
                className="mt-4 inline-block font-medium text-kinetic-700 underline underline-offset-4 hover:text-kinetic-800"
              >
                corrections@personalagents.com
              </a>
            </div>
          </div>
        </div>

        <section className="mt-20 border-t border-space-200 pt-12">
          <h2 className="text-2xl sm:text-3xl">The corrections record</h2>

          <div
            className={`mt-6 max-w-3xl rounded-card border p-7 ${TONE_STYLE[summary.tone]}`}
          >
            <p className="text-lg font-medium text-space-900">{summary.headline}</p>
            <p className="mt-3 text-space-700">{summary.detail}</p>
          </div>

          {trail.status === 'ok' && trail.entries.length > 0 ? (
            <ol className="mt-10 space-y-8">
              {trail.entries.map((entry) => (
                <li
                  key={entry.key}
                  className="rounded-card border border-space-200 bg-white p-7"
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
                    <h3 className="text-lg font-medium text-space-900">
                      {entry.platformName}
                    </h3>
                    <p className="font-mono text-xs uppercase tracking-[0.16em] text-space-500">
                      Published {entry.publishedLabel} · removed {entry.removedLabel}
                    </p>
                  </div>

                  <p className="mt-3 text-space-700">{entry.kindLabel}.</p>

                  {entry.reason ? (
                    <p className="mt-4 border-l-2 border-kinetic-400 pl-6 text-space-700">
                      <span className="font-medium text-space-900">Reason given:</span>{' '}
                      {entry.reason}
                    </p>
                  ) : null}

                  <p className="mt-4 text-space-700">{entry.changeSummary}</p>

                  {entry.changes && entry.changes.length > 0 ? (
                    <dl className="mt-6 space-y-5">
                      {entry.changes.map((change, index) => (
                        <div
                          key={`${change.kind}-${change.label}-${index}`}
                          className="border-l-2 border-space-200 pl-6"
                        >
                          <dt className="font-mono text-xs uppercase tracking-[0.16em] text-space-500">
                            {change.kind === 'removed'
                              ? 'Withdrawn'
                              : change.kind === 'revised'
                                ? 'Corrected'
                                : 'Added'}{' '}
                            · {change.section}
                          </dt>
                          <dd className="mt-2 space-y-1 text-space-700">
                            {change.before ? (
                              <p>
                                <span className="text-space-500">Was:</span>{' '}
                                {change.before}
                              </p>
                            ) : null}
                            {change.after ? (
                              <p>
                                <span className="text-space-500">Now:</span> {change.after}
                              </p>
                            ) : null}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  ) : null}

                  <p className="mt-6 text-sm text-space-600">
                    {entry.currentStatus}{' '}
                    {entry.profilePath ? (
                      <Link
                        href={entry.profilePath}
                        className="font-medium text-kinetic-700 underline underline-offset-4 hover:text-kinetic-800"
                      >
                        Read the current profile
                      </Link>
                    ) : null}
                  </p>
                </li>
              ))}
            </ol>
          ) : null}
        </section>
      </div>
    </>
  )
}
