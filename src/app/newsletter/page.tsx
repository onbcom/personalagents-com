import type { Metadata } from 'next'
import { PageHeader } from '@/components/page-header'
import { subscribeAction } from './actions'

export const metadata: Metadata = {
  title: 'Newsletter | PersonalAgents.com',
  description:
    'An occasional email covering what changed in the record: which platform claims were newly verified, which expired, and which were withdrawn.',
  alternates: { canonical: '/newsletter/' },
}

const STATUS_COPY: Record<string, { tone: 'ok' | 'error'; message: string }> = {
  sent: {
    tone: 'ok',
    message: 'Check your inbox for a confirmation link. Nothing is sent until you click it.',
  },
  invalid: { tone: 'error', message: 'Enter a valid email address and try again.' },
  limited: { tone: 'error', message: 'Too many attempts from this connection. Try again shortly.' },
  error: { tone: 'error', message: 'Something went wrong. Try again in a moment.' },
}

export default async function NewsletterPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string }>
}) {
  const { status } = await searchParams
  const result = status ? STATUS_COPY[status] : undefined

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
            <h2 className="text-2xl sm:text-3xl">Get the changes, nothing else</h2>
            <div className="mt-5 space-y-4 text-space-700">
              <p>
                Enter your address below. We send one confirmation email —
                click the link in it and you are on the list. Nothing is sent
                to an address that has not confirmed.
              </p>
              <p>
                Every issue after that will contain only claim changes
                traceable to captured sources, the same standard the public
                pages are held to. There is no fixed schedule: an issue goes
                out when there is a change to report, not on a calendar.
              </p>
            </div>

            <form action={subscribeAction} className="mt-8 flex max-w-md flex-col gap-3 sm:flex-row">
              <label htmlFor="newsletter-email" className="sr-only">
                Email address
              </label>
              <input
                id="newsletter-email"
                name="email"
                type="email"
                required
                maxLength={320}
                placeholder="you@example.com"
                className="flex-1 rounded-full border border-space-300 bg-white px-5 py-3 text-space-950 placeholder:text-space-400 focus:border-space-950 focus:outline-none"
              />
              <button
                type="submit"
                className="rounded-full bg-space-950 px-6 py-3 font-medium text-white transition-colors hover:bg-space-800"
              >
                Subscribe
              </button>
            </form>

            {result ? (
              <p
                role="status"
                className={`mt-4 text-sm ${result.tone === 'ok' ? 'text-kinetic-700' : 'text-red-700'}`}
              >
                {result.message}
              </p>
            ) : null}
          </div>

          <div className="lg:col-span-5">
            <div className="rounded-card border border-space-200 bg-white p-7">
              <h2 className="font-mono text-xs uppercase tracking-[0.16em] text-space-500">
                What this is
              </h2>
              <ul className="mt-5 space-y-4 text-space-700">
                <li>Your address is used for this newsletter and nothing else.</li>
                <li>It is not sold, shared, or used to target advertising.</li>
                <li>Confirmation is required before anything is sent — double opt-in.</li>
                <li>Every issue carries a working one-click unsubscribe link.</li>
              </ul>
            </div>
          </div>
        </div>
      </div>
    </>
  )
}
