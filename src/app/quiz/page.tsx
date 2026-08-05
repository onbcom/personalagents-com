import type { Metadata } from 'next'
import Link from 'next/link'
import { PageHeader } from '@/components/page-header'

export const metadata: Metadata = {
  title: 'Find the right personal AI agent | PersonalAgents.com',
  description:
    'Answer a short set of questions about how you work and what you are allowed to connect. The finder returns a shortlist with its reasoning shown, or tells you nothing verified fits yet.',
  alternates: { canonical: '/quiz/' },
}

const GUARANTEES = [
  {
    title: 'The reasoning is shown',
    detail:
      'Every option comes with the specific answers that produced it and the verified claims behind it. If you disagree with the reasoning you can see exactly where it went wrong.',
  },
  {
    title: 'Nothing is ranked by payment',
    detail:
      'The scoring code has no access to commercial or referral data. Not as a promise — the data is structurally unavailable to it.',
  },
  {
    title: 'It will tell you when nothing fits',
    detail:
      'The finder returns at most three options and is permitted to return none. An empty result is a real answer, not a failure to produce one.',
  },
] as const

export default function QuizPage() {
  return (
    <>
      <PageHeader
        eyebrow="Finder"
        title="Find the right agent for how you work"
        standfirst="A short set of questions about your constraints, scored against verified platform claims — with every step of the reasoning visible."
      />

      <div className="mx-auto max-w-6xl px-5 py-16 lg:py-20">
        <div className="grid gap-12 lg:grid-cols-12">
          <div className="lg:col-span-7">
            <h2 className="text-2xl sm:text-3xl">Not open yet</h2>
            <div className="mt-5 space-y-4 text-space-700">
              <p>
                The finder scores platforms against verified claims. No
                platform has completed claim verification yet, so running it
                today would return an empty result for everyone — which is
                accurate, but not worth your time.
              </p>
              <p>
                It opens when the first profiles clear review. Until then the
                role guides cover the same decision without depending on any
                claim about a specific product.
              </p>
            </div>

            <div className="mt-9 flex flex-wrap gap-4">
              <Link
                href="/use-cases/"
                className="rounded-full bg-space-950 px-6 py-3 font-medium text-white transition-colors hover:bg-space-800"
              >
                Browse the role guides
              </Link>
              <Link
                href="/methodology/"
                className="rounded-full border border-space-300 px-6 py-3 font-medium text-space-900 transition-colors hover:bg-space-100"
              >
                How verification works
              </Link>
            </div>
          </div>

          <div className="lg:col-span-5">
            <h2 className="font-mono text-xs uppercase tracking-[0.16em] text-space-500">
              What it will do
            </h2>
            <dl className="mt-5 space-y-px overflow-hidden rounded-card border border-space-200 bg-space-200">
              {GUARANTEES.map((item) => (
                <div key={item.title} className="bg-white p-6">
                  <dt className="text-base">{item.title}</dt>
                  <dd className="mt-1 text-sm text-space-700">
                    {item.detail}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
      </div>
    </>
  )
}
