import type { Metadata } from 'next'
import Link from 'next/link'
import { PageHeader } from '@/components/page-header'

export const metadata: Metadata = {
  title: 'Terms of use | PersonalAgents.com',
  description:
    'A plain-language summary of what this site is for, what it is not, and what using it means — information rather than advice, and no warranty on platforms that change over time.',
  alternates: { canonical: '/terms/' },
}

const SECTIONS = [
  {
    heading: 'What this is',
    body: 'This is a plain-language summary of how PersonalAgents.com is intended to be used, written to be read rather than skipped. It is not a substitute for a lawyer if you need one for your own situation.',
  },
  {
    heading: 'Information, not advice',
    body: 'Everything published here is information about personal AI agent platforms — what they claim to do, what has been verified about them, and how they compare. It is not professional, legal, financial, medical, or regulatory advice, and it should not be treated as a substitute for advice specific to your situation.',
  },
  {
    heading: 'Your compliance obligations are yours',
    body: 'If you choose a platform based on something you read here, the legal, regulatory, security, or contractual obligations that come with using it are yours to meet. Nothing on this site transfers that responsibility.',
  },
  {
    heading: 'Claims carry a verification date, not a guarantee',
    body: 'Every claim published here is checked against a source at a point in time. Platforms change their pricing, features, and policies without notice, and a claim can become outdated between verification cycles. Check the date on any claim you are relying on.',
  },
  {
    heading: 'No warranty',
    body: 'This site is provided as-is. We work to keep it accurate, but we make no warranty that any page is complete, current, or error-free at the moment you read it — that is what the corrections process exists to catch and fix.',
  },
  {
    heading: 'The setup service has its own terms',
    body: 'If and when you engage the paid setup service, that engagement is governed by a separate agreement specific to it, not by this page. These terms cover use of the informational site only.',
  },
] as const

export default function TermsPage() {
  return (
    <>
      <PageHeader
        eyebrow="Legal"
        title="Terms of use"
        standfirst="Short, in plain language, and read before you rely on anything published here."
      />

      <div className="mx-auto max-w-6xl px-5 py-16 lg:py-20">
        <div className="max-w-3xl space-y-10">
          {SECTIONS.map((section) => (
            <section key={section.heading}>
              <h2 className="text-xl font-medium text-space-900 sm:text-2xl">
                {section.heading}
              </h2>
              <p className="mt-3 text-space-700">{section.body}</p>
            </section>
          ))}

          <section className="rounded-card border border-space-200 bg-white p-7">
            <h2 className="font-mono text-xs uppercase tracking-[0.16em] text-space-500">
              Questions
            </h2>
            <p className="mt-4 text-space-700">
              If any of this is unclear, or you want to check how it applies
              to a specific situation, write to us rather than guess.
            </p>
            <a
              href="mailto:hello@personalagents.com"
              className="mt-4 inline-block font-medium text-kinetic-700 underline underline-offset-4 hover:text-kinetic-800"
            >
              hello@personalagents.com
            </a>
          </section>

          <p className="text-sm text-space-500">
            See also our{' '}
            <Link
              href="/privacy/"
              className="font-medium text-kinetic-700 underline underline-offset-4 hover:text-kinetic-800"
            >
              privacy page
            </Link>{' '}
            and{' '}
            <Link
              href="/disclosure/"
              className="font-medium text-kinetic-700 underline underline-offset-4 hover:text-kinetic-800"
            >
              commercial disclosure
            </Link>
            .
          </p>
        </div>
      </div>
    </>
  )
}
