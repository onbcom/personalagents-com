import type { Metadata } from 'next'
import Link from 'next/link'
import { PageHeader } from '@/components/page-header'

export const metadata: Metadata = {
  title: 'How we verify | PersonalAgents.com',
  description:
    'The verification method behind every published statement: atomic claims, captured sources, human review, expiry dates, and a publication step that fails closed.',
  alternates: { canonical: '/methodology/' },
}

const RULES = [
  {
    title: 'Claims are atomic',
    detail:
      'A platform profile is not written as prose and then sourced afterwards. Each individual fact — a price, a limit, a supported integration, a retention policy — is recorded separately and carries its own source, its own verification date, and its own review state. A page is assembled from approved claims.',
  },
  {
    title: 'Sources are captured, not linked',
    detail:
      'A link is not evidence, because the page behind it changes. When a claim is recorded, the source page is captured and checksummed. If a vendor later edits or removes it, the evidence that was actually relied on still exists and can be re-read.',
  },
  {
    title: 'A human approves every claim',
    detail:
      'Research is assisted, but publication is not automatic. Each claim is reviewed against its captured source by a person who can approve it, reject it, or flag it as unclear. Nothing reaches a public page without that step.',
  },
  {
    title: 'Claims expire',
    detail:
      'Agent platforms change frequently, so a verified claim is only verified as of a date. Each carries an expiry. When it lapses, the claim is withdrawn from public pages until it is re-verified, rather than being left standing.',
  },
  {
    title: 'Publication fails closed',
    detail:
      'If a claim is unapproved, rejected, expired, or contradicted by another claim, the publication step withholds it. The failure mode is a page that says less than it could, never a page that says more than it can support.',
  },
  {
    title: 'Recommendations cannot be bought',
    detail:
      'The service that produces a recommendation has no structural access to commercial or referral data — not as a policy, but because the scoring code cannot read those fields. A paid relationship cannot move a platform up a list.',
  },
] as const

export default function MethodologyPage() {
  return (
    <>
      <PageHeader
        eyebrow="Trust"
        title="How we verify"
        standfirst="This site exists so a selection decision can rest on something auditable. That only works if the rules are specific enough to be checked — and enforced in software rather than promised in a paragraph."
      />

      <div className="mx-auto max-w-6xl px-5 py-16 lg:py-20">
        <div className="max-w-2xl">
          <h2 className="text-2xl sm:text-3xl">The rules</h2>
          <p className="mt-4 text-space-700">
            Every one of these is a constraint on what the software is able to
            publish, not a description of intent.
          </p>
        </div>

        <ol className="mt-12 space-y-px overflow-hidden rounded-card border border-space-200 bg-space-200">
          {RULES.map((rule, index) => (
            <li
              key={rule.title}
              className="grid gap-4 bg-white p-7 sm:grid-cols-12 sm:gap-8 sm:p-9"
            >
              <div className="sm:col-span-4">
                <span className="font-mono text-sm text-kinetic-700">
                  {String(index + 1).padStart(2, '0')}
                </span>
                <h3 className="mt-2 text-lg">{rule.title}</h3>
              </div>
              <p className="text-space-700 sm:col-span-8">{rule.detail}</p>
            </li>
          ))}
        </ol>

        <section className="mt-20 grid gap-10 lg:grid-cols-12">
          <div className="lg:col-span-5">
            <h2 className="text-2xl sm:text-3xl">What we got wrong before</h2>
          </div>
          <div className="space-y-4 text-space-700 lg:col-span-7">
            <p>
              An earlier version of this site published platform rankings,
              rating scores, and claims of independent testing that were not
              backed by any record of testing having happened. It described
              itself in terms it had not earned.
            </p>
            <p>
              Those statements have been withdrawn rather than reworded, and
              the review process above exists so that the same failure cannot
              recur quietly. Where a question has not been answered yet, the
              site now says so.
            </p>
            <Link
              href="/directory/"
              className="inline-block font-medium text-kinetic-700 underline underline-offset-4 hover:text-kinetic-800"
            >
              See the current state of the directory
            </Link>
          </div>
        </section>
      </div>
    </>
  )
}
