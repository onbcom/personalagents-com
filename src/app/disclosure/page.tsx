import type { Metadata } from 'next'
import Link from 'next/link'
import { PageHeader } from '@/components/page-header'

export const metadata: Metadata = {
  title: 'Commercial disclosure | PersonalAgents.com',
  description:
    'How recommendations on this site are kept separate from money: the scoring engine cannot read commercial data, the paid setup service comes after a recommendation, and there are currently no affiliate relationships.',
  alternates: { canonical: '/disclosure/' },
}

const PRINCIPLES = [
  {
    label: 'A structural wall, not a policy',
    body: 'The service that produces a recommendation has no field in its data model for price paid, referral status, or partnership tier. That is not an internal rule the team follows — the scoring code has nothing to read even if someone wanted it to prefer a paying platform.',
  },
  {
    label: 'The setup service comes after, not instead of',
    body: 'This site’s business model is a paid implementation service. It is only ever offered once a recommendation has already been produced, and it does not change which platform was recommended. Paying for setup help is a separate decision from getting an answer.',
  },
  {
    label: 'Affiliate relationships: none at present',
    body: 'There are currently no affiliate, referral, or revenue-share relationships with any platform covered on this site. If that ever changes, the relationship will be disclosed on a per-platform basis and recorded here — this page is the single place that record lives.',
  },
] as const

export default function DisclosurePage() {
  return (
    <>
      <PageHeader
        eyebrow="Trust"
        title="Commercial disclosure"
        standfirst="A recommendation is only worth trusting if it could not have been purchased. Here is exactly how that is enforced, and exactly what the current commercial relationships are."
      />

      <div className="mx-auto max-w-6xl px-5 py-16 lg:py-20">
        <div className="grid gap-px overflow-hidden rounded-card border border-space-200 bg-space-200 md:grid-cols-3">
          {PRINCIPLES.map((principle) => (
            <div key={principle.label} className="bg-white p-7 sm:p-9">
              <h2 className="text-lg font-medium text-space-900">
                {principle.label}
              </h2>
              <p className="mt-3 text-space-700">{principle.body}</p>
            </div>
          ))}
        </div>

        <section className="mt-16 grid gap-10 lg:grid-cols-12">
          <div className="lg:col-span-5">
            <h2 className="text-2xl sm:text-3xl">Why this needs saying</h2>
          </div>
          <div className="space-y-4 text-space-700 lg:col-span-7">
            <p>
              Most sites in this category earn money through affiliate links
              on the same pages that rank the products those links point to.
              That arrangement does not automatically make a ranking
              dishonest, but it does mean the incentive exists and a reader
              has no way to check it from outside.
            </p>
            <p>
              This site is built so that check does not depend on trust. The
              scoring code and the commercial code do not share the data
              they would need to influence each other. This page exists so
              that claim can be verified over time rather than taken on
              faith at launch.
            </p>
          </div>
        </section>

        <section className="mt-16 rounded-card border border-space-200 bg-space-950 p-8 sm:p-10">
          <h2 className="font-mono text-xs uppercase tracking-[0.16em] text-kinetic-400">
            Current status
          </h2>
          <p className="mt-4 max-w-2xl text-white">
            The paid setup service is not selling yet, and the directory and
            finder that would drive it are not live. There is nothing to
            disclose beyond the principles above because there is no
            commercial activity happening on the site at this stage.
          </p>
          <Link
            href="/setup/"
            className="mt-5 inline-block font-medium text-kinetic-400 underline underline-offset-4 hover:text-kinetic-300"
          >
            Read what the setup service will and will not cover
          </Link>
        </section>
      </div>
    </>
  )
}
