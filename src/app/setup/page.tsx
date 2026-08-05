import type { Metadata } from 'next'
import Link from 'next/link'
import { PageHeader, EvidenceNotice } from '@/components/page-header'

export const metadata: Metadata = {
  title: 'Setup service | PersonalAgents.com',
  description:
    'A tightly scoped paid implementation service, offered only after a recommendation. Not selling yet — what it would cover, what it explicitly is not, and how it stays separate from recommendations.',
  alternates: { canonical: '/setup/' },
}

const IN_SCOPE = [
  'Implementing the specific platform you were recommended, inside your own accounts.',
  'Configuring the workflows you discussed during the recommendation, not a generic setup.',
  'Handing over documentation of what was configured and why, so you are not dependent on us to maintain it.',
] as const

const NOT_IN_SCOPE = [
  'Open-ended consulting on your broader AI or software strategy.',
  'An ongoing managed service running the platform on your behalf.',
  'A reseller arrangement — you hold the account and the vendor relationship, not us.',
] as const

export default function SetupPage() {
  return (
    <>
      <PageHeader
        eyebrow="Service"
        title="Setup service"
        standfirst="A tightly scoped, paid service to implement a platform you were already recommended — not a way to get a recommendation, and not open yet."
      />

      <div className="mx-auto max-w-6xl px-5 py-16 lg:py-20">
        <EvidenceNotice>
          <p>
            This service is not selling yet. There is no price, no
            payment flow, no booking calendar, and nothing to sign up for
            below. It opens once the research pipeline that produces
            recommendations is live, because the service only makes sense
            after a recommendation exists.
          </p>
        </EvidenceNotice>

        <section className="mt-16 grid gap-px overflow-hidden rounded-card border border-space-200 bg-space-200 md:grid-cols-2">
          <div className="bg-white p-7 sm:p-9">
            <h2 className="font-mono text-xs uppercase tracking-[0.16em] text-kinetic-700">
              In scope
            </h2>
            <ul className="mt-5 space-y-4">
              {IN_SCOPE.map((item) => (
                <li key={item} className="text-space-700">
                  {item}
                </li>
              ))}
            </ul>
          </div>
          <div className="bg-white p-7 sm:p-9">
            <h2 className="font-mono text-xs uppercase tracking-[0.16em] text-space-500">
              Not in scope
            </h2>
            <ul className="mt-5 space-y-4">
              {NOT_IN_SCOPE.map((item) => (
                <li key={item} className="text-space-700">
                  {item}
                </li>
              ))}
            </ul>
          </div>
        </section>

        <section className="mt-16 grid gap-10 lg:grid-cols-12">
          <div className="lg:col-span-5">
            <h2 className="text-2xl sm:text-3xl">Why it comes after, not before</h2>
          </div>
          <div className="space-y-4 text-space-700 lg:col-span-7">
            <p>
              You would only ever be offered this service once the free
              recommendation — from the finder or the voice consultation —
              has already told you which platform fits. The engagement is
              about implementing that answer, not producing it.
            </p>
            <p>
              This service has no path back into how a recommendation is
              produced. It cannot move a platform up a ranking, and it is
              not a way to buy a particular outcome.
            </p>
            <Link
              href="/disclosure/"
              className="inline-block font-medium text-kinetic-700 underline underline-offset-4 hover:text-kinetic-800"
            >
              Read the full commercial disclosure
            </Link>
          </div>
        </section>

        <section className="mt-16 rounded-card border border-space-200 bg-space-950 p-8 sm:p-10">
          <h2 className="font-mono text-xs uppercase tracking-[0.16em] text-kinetic-400">
            When this opens
          </h2>
          <p className="mt-4 max-w-2xl text-white">
            The directory is empty and the finder is not open, so there is
            no recommendation yet for a setup engagement to follow. This
            page will describe scope, process, and pricing once the
            service is actually available — not before.
          </p>
        </section>
      </div>
    </>
  )
}
