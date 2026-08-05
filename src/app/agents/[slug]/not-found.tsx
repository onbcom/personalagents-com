/**
 * The answer when there is no profile to serve.
 *
 * `loadPublicProfile` returns null for every reason a profile is unavailable —
 * never published, withdrawn, superseded, stored in a shape that no longer
 * validates, a slug outside the URL space, or a database the site cannot reach
 * — and this page is the single response to all of them. It deliberately does
 * not say which: distinguishing "no such platform" from "not published yet"
 * would tell an anonymous visitor what exists in an unpublished state, which is
 * editorial information.
 *
 * Worth being explicit rather than leaving the framework default here. On a
 * site whose premise is that an empty record is stated rather than filled in,
 * "This page could not be found" is a weaker answer than saying plainly that
 * nothing has cleared verification.
 */
import type { Metadata } from 'next'
import Link from 'next/link'
import { PageHeader } from '@/components/page-header'

export const metadata: Metadata = {
  title: 'No published profile',
  robots: { index: false, follow: false },
}

export default function AgentProfileNotFound() {
  return (
    <>
      <PageHeader
        eyebrow="Platform profile"
        title="No published profile at this address"
        standfirst="Nothing is published here, so nothing is shown. A profile appears only once its claims have been verified against captured sources and approved by a reviewer."
      />

      <div className="mx-auto max-w-6xl px-5 py-16 lg:py-20">
        <div className="grid gap-12 lg:grid-cols-12">
          <div className="lg:col-span-7">
            <h2 className="text-2xl sm:text-3xl">Why you are seeing this</h2>
            <div className="mt-5 space-y-4 text-space-700">
              <p>
                A profile is served only while a reviewer-approved version of it
                is live. That means this address has no profile yet, had one
                that was withdrawn, or names a platform we have not researched.
                We do not distinguish between those here, because what a
                platform&rsquo;s unpublished record contains is not something a
                page should disclose.
              </p>
              <p>
                Publishing a placeholder summary assembled from a vendor&rsquo;s
                marketing pages would fill this space in an afternoon. It is
                also the practice this site was rebuilt to stop.
              </p>
            </div>

            <div className="mt-9 flex flex-wrap gap-4">
              <Link
                href="/directory/"
                className="rounded-full bg-space-950 px-6 py-3 font-medium text-white transition-colors hover:bg-space-800"
              >
                Browse the directory
              </Link>
              <Link
                href="/methodology/"
                className="rounded-full border border-space-300 px-6 py-3 font-medium text-space-900 transition-colors hover:bg-space-100"
              >
                How we verify a profile
              </Link>
            </div>
          </div>

          <div className="lg:col-span-5">
            <aside className="rounded-card border border-space-200 bg-white p-7">
              <h2 className="font-mono text-xs uppercase tracking-[0.16em] text-space-500">
                Think this is wrong?
              </h2>
              <p className="mt-4 text-space-700">
                If a profile used to be at this address, or a platform you
                expected is missing, tell us. Corrections are logged publicly
                along with what changed.
              </p>
              <Link
                href="/corrections/"
                className="mt-5 inline-block text-kinetic-700 underline underline-offset-2 hover:text-kinetic-800"
              >
                Corrections and how to report one
              </Link>
            </aside>
          </div>
        </div>
      </div>
    </>
  )
}
