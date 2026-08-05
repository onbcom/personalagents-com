import type { Metadata } from 'next'
import Link from 'next/link'
import { PageHeader } from '@/components/page-header'

export const metadata: Metadata = {
  title: 'Newsletter | PersonalAgents.com',
  description:
    'An occasional email covering what changed in the record: which platform claims were newly verified, which expired, and which were withdrawn.',
  alternates: { canonical: '/newsletter/' },
}

export default function NewsletterPage() {
  return (
    <>
      <PageHeader
        eyebrow="Newsletter"
        title="What changed in the record"
        standfirst="An occasional email summarising newly verified claims, claims that expired, and claims withdrawn after a vendor changed something. No launch roundups."
      />

      <div className="mx-auto max-w-6xl px-5 py-16 lg:py-20">
        <div className="grid gap-12 lg:grid-cols-12">
          <div className="lg:col-span-7">
            <h2 className="text-2xl sm:text-3xl">Not open for sign-ups yet</h2>
            <div className="mt-5 space-y-4 text-space-700">
              <p>
                There is nothing to report until the first platform claims
                clear verification, so the list is not taking addresses. A
                sign-up form that collects your email for a newsletter with no
                content and no send date would be a small dishonesty of exactly
                the kind this rebuild exists to remove.
              </p>
              <p>
                When it opens, every issue will contain only claim changes
                traceable to captured sources — the same standard the public
                pages are held to.
              </p>
            </div>

            <Link
              href="/methodology/"
              className="mt-9 inline-block rounded-full bg-space-950 px-6 py-3 font-medium text-white transition-colors hover:bg-space-800"
            >
              How verification works
            </Link>
          </div>

          <div className="lg:col-span-5">
            <div className="rounded-card border border-space-200 bg-white p-7">
              <h2 className="font-mono text-xs uppercase tracking-[0.16em] text-space-500">
                When it does open
              </h2>
              <ul className="mt-5 space-y-4 text-space-700">
                <li>Your address is used for this newsletter and nothing else.</li>
                <li>It is not sold, shared, or used to target advertising.</li>
                <li>Every email carries a working one-click unsubscribe.</li>
              </ul>
            </div>
          </div>
        </div>
      </div>
    </>
  )
}
