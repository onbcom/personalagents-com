import type { Metadata } from 'next'
import Link from 'next/link'
import { PageHeader, EvidenceNotice } from '@/components/page-header'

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

export default function CorrectionsPage() {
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
                There is no public corrections log to browse yet — the
                research pipeline that would generate one is not live. This
                page describes the policy that will govern it once claims
                are being published.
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
      </div>
    </>
  )
}
