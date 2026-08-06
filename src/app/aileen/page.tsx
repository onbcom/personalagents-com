import type { Metadata } from 'next'
import { PageHeader } from '@/components/page-header'

export const metadata: Metadata = {
  title: 'Meet Aileen, our AI voice guide | PersonalAgents.com',
  description:
    'Aileen is the PersonalAgents.com AI voice guide, built to help you explain what you want handled and understand your practical options. Not live yet — no sign-up, no call.',
  alternates: { canonical: '/aileen/' },
}

export default function AileenPage() {
  return (
    <>
      <PageHeader
        eyebrow="A simpler way to start"
        title="Meet Aileen, your AI voice guide"
        standfirst="Tell Aileen what you want off your plate. She'll ask a few simple questions, explain your options in plain English, and help you choose a practical next step."
      />

      {/*
       * Deliberately unconditional and deliberately non-submitting: this page
       * never reads the voice-enabled feature flag or its environment
       * variable, never renders a click-to-call phone link, and contains no
       * form, server action, or email capture of any kind. Phase 5 must
       * never expose a live call path or a launch-list signup from this page
       * regardless of env state (INTPREV-04 / INTPREV-12, corrected
       * 2026-08-06 — a separate Aileen launch-list workflow was never
       * authorized). The only way this page ever changes is a future,
       * separately-authorized change to this file itself.
       */}
      <div className="mx-auto max-w-6xl px-5 py-20 lg:py-24">
        <div className="grid gap-12 lg:grid-cols-12">
          <div className="lg:col-span-7">
            <div className="rounded-card border border-space-200 bg-white p-7">
              <h2 className="font-mono text-xs uppercase tracking-[0.16em] text-space-500">
                Where this stands
              </h2>
              <p className="mt-4 text-space-700">
                Aileen isn&apos;t live yet. There&apos;s no sign-up and no call
                to make here today — check back on this page for updates.
              </p>
            </div>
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
