import type { Metadata } from 'next'
import { PageHeader } from '@/components/page-header'
import { joinAileenLaunchListAction } from './actions'

export const metadata: Metadata = {
  title: 'Meet Aileen, our AI voice guide | PersonalAgents.com',
  description:
    'Aileen is the PersonalAgents.com AI voice guide, built to help you explain what you want handled and understand your practical options. Not live yet — join the launch list.',
  alternates: { canonical: '/aileen/' },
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

export default async function AileenPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string }>
}) {
  const { status } = await searchParams
  const result = status ? STATUS_COPY[status] : undefined

  return (
    <>
      <PageHeader
        eyebrow="A simpler way to start"
        title="Meet Aileen, your AI voice guide"
        standfirst="Tell Aileen what you want off your plate. She'll ask a few simple questions, explain your options in plain English, and help you choose a practical next step."
      />

      {/*
       * Deliberately unconditional: this page never reads the voice-enabled
       * feature flag or its environment variable, and never renders a
       * click-to-call phone link. Phase 5 must never expose a live call path
       * from this page regardless of env state (INTPREV-04 / INTPREV-12) —
       * even if the flag this repo's voice adapter checks elsewhere is ever
       * mis-set on this deployment, there is no branch here for it to flip.
       * The only way this page ever shows a live-call state is a future,
       * separately-planned change to this file itself.
       */}
      <div className="mx-auto max-w-6xl px-5 py-20 lg:py-24">
        <div className="grid gap-12 lg:grid-cols-12">
          <div className="lg:col-span-7">
            <div className="rounded-card border border-space-200 bg-white p-7">
              <h2 className="font-mono text-xs uppercase tracking-[0.16em] text-space-500">
                Where this stands
              </h2>
              <p className="mt-4 text-space-700">
                Aileen isn&apos;t live yet. Join the launch list and we&apos;ll
                let you know the moment the voice guide is ready to call.
              </p>
            </div>

            <form
              action={joinAileenLaunchListAction}
              className="mt-8 flex max-w-md flex-col gap-3 sm:flex-row"
            >
              <label htmlFor="aileen-email" className="sr-only">
                Email address
              </label>
              <input
                id="aileen-email"
                name="email"
                type="email"
                required
                maxLength={320}
                placeholder="you@example.com"
                className="flex-1 rounded-full border border-space-300 bg-white px-5 py-3 text-space-950 placeholder:text-space-400 focus:border-space-950 focus:outline-none"
              />

              {/* Honeypot: hidden from real visitors, never filled by one. */}
              <label
                htmlFor="aileen-company-website"
                className="sr-only"
                aria-hidden="true"
              >
                Leave this field blank
              </label>
              <input
                id="aileen-company-website"
                name="company_website"
                type="text"
                tabIndex={-1}
                autoComplete="off"
                aria-hidden="true"
                className="hidden"
              />

              <button
                type="submit"
                className="rounded-full bg-space-950 px-6 py-3 font-medium text-white transition-colors hover:bg-space-800"
              >
                Tell me when she&apos;s ready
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
                What Aileen will do
              </h2>
              <ul className="mt-5 space-y-4 text-space-700">
                <li>Ask what you want handled, in plain conversation.</li>
                <li>
                  Explain the practical options and what stays under your
                  control.
                </li>
                <li>
                  Hand you off to the finder or the setup service — never a
                  sale on the call.
                </li>
              </ul>
            </div>
          </div>
        </div>
      </div>
    </>
  )
}
