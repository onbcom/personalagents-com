import type { Metadata } from 'next'
import Link from 'next/link'
import { TaskChipInput } from '@/components/task-chip-input'

export const metadata: Metadata = {
  title: 'PersonalAgents.com | Evidence-backed personal AI agent research',
  description:
    'Independent research on personal AI agent platforms. Every published platform fact traces to a recorded claim and a captured source, with the verification date shown.',
  alternates: { canonical: '/' },
}

const PRINCIPLES = [
  {
    label: '01',
    title: 'Every fact has a source',
    body: 'A platform detail only appears on this site once it is recorded as an atomic claim, attached to the page it came from, and captured so the source can still be checked after the vendor edits it.',
  },
  {
    label: '02',
    title: 'Verification dates are shown, not hidden',
    body: 'Agent platforms change monthly. Each claim carries the date it was last verified. When a claim goes stale, it is withdrawn from the page rather than quietly left standing.',
  },
  {
    label: '03',
    title: 'We do not publish what we have not checked',
    body: 'No invented benchmark scores. No “we tested dozens of platforms” unless testing actually happened. Where a question is unanswered, the honest answer is that it is unanswered.',
  },
  {
    label: '04',
    title: 'Recommendations cannot be bought',
    body: 'The service that ranks options has no structural access to commercial or referral data. A paid relationship cannot move a platform up a list, because the ranking code cannot read it.',
  },
] as const

export default function HomePage() {
  return (
    <>
      {/* Layered hero — asymmetric, type-led, per DESIGN.md */}
      <section className="relative overflow-hidden border-b border-space-200 bg-space-950">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -right-32 -top-24 h-[32rem] w-[32rem] rounded-full bg-kinetic-500/20 blur-3xl"
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -bottom-40 left-1/3 h-96 w-96 rounded-full bg-neural-600/20 blur-3xl"
        />

        <div className="relative mx-auto grid max-w-6xl gap-12 px-5 lg:grid-cols-12 py-24 lg:py-32">
          <div className="pa-fade-up lg:col-span-7">
            <p className="font-mono text-xs uppercase tracking-[0.2em] text-kinetic-400">
              Independent · Evidence-backed
            </p>
            <h1 className="mt-5 text-4xl text-white sm:text-5xl lg:text-6xl">
              Get one thing off your plate.
            </h1>
            <p className="mt-6 max-w-xl text-lg text-space-300">
              Tell us what you want handled. We check it against verified
              platform evidence and point you to what actually fits — or tell
              you honestly that nothing here fits yet.
            </p>

            <form
              action="/quiz/"
              method="get"
              className="mt-9 max-w-xl"
            >
              <TaskChipInput />
              <button
                type="submit"
                className="mt-5 rounded-full bg-kinetic-400 px-6 py-3 font-medium text-space-950 transition-colors hover:bg-kinetic-300"
              >
                Find what can help
              </button>
            </form>

            <div className="mt-6 flex flex-wrap items-center gap-4">
              <Link
                href="/methodology/"
                className="text-sm font-medium text-white underline underline-offset-4 hover:text-kinetic-300"
              >
                How we verify
              </Link>
            </div>
          </div>

          {/* Honest status panel instead of a decorative stat wall. */}
          <div className="lg:col-span-5 lg:pl-6">
            <div className="rounded-card border border-white/12 bg-white/5 p-7 backdrop-blur-sm">
              <h2 className="font-mono text-xs uppercase tracking-[0.16em] text-space-300">
                Current state of the record
              </h2>
              <dl className="mt-5 space-y-5 text-sm">
                <div>
                  <dt className="text-space-300">Verified platform profiles</dt>
                  <dd className="mt-1 text-2xl font-semibold text-white">
                    Being built
                  </dd>
                </div>
                <div>
                  <dt className="text-space-300">Publication rule</dt>
                  <dd className="mt-1 text-white">
                    A profile goes live only when its claims are individually
                    approved against a captured source.
                  </dd>
                </div>
              </dl>
              <p className="mt-6 border-t border-white/12 pt-5 text-sm text-space-300">
                We would rather show you an empty directory than a confident one
                we cannot support.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* Principles — a numbered editorial list, deliberately not an icon-tile grid */}
      <section className="mx-auto max-w-6xl px-5 py-20 lg:py-28">
        <div className="max-w-2xl">
          <h2 className="text-3xl sm:text-4xl">
            The rules this site is built on
          </h2>
          <p className="mt-4 text-space-700">
            The whole point of the site is that you can trust the research
            enough to decide from it. These constraints are enforced in the
            software, not just stated here.
          </p>
        </div>

        <ol className="mt-14 space-y-px overflow-hidden rounded-card border border-space-200 bg-space-200">
          {PRINCIPLES.map((principle) => (
            <li
              key={principle.label}
              className="grid gap-4 bg-white p-7 sm:grid-cols-12 sm:gap-8 sm:p-9"
            >
              <div className="sm:col-span-3">
                <span className="font-mono text-sm text-kinetic-700">
                  {principle.label}
                </span>
                <h3 className="mt-2 text-lg">{principle.title}</h3>
              </div>
              <p className="text-space-700 sm:col-span-9">{principle.body}</p>
            </li>
          ))}
        </ol>
      </section>

      {/* Closing CTA */}
      <section className="border-y border-space-200 bg-white py-20 lg:py-24">
        <div className="mx-auto flex max-w-6xl flex-col gap-6 px-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="max-w-xl">
            <h2 className="text-2xl sm:text-3xl">
              Not sure which platform fits how you actually work?
            </h2>
            <p className="mt-3 text-space-700">
              Answer a short set of questions. You get a shortlist with the
              reasons behind it and the limitations stated up front — or an
              honest “nothing here fits yet”.
            </p>
          </div>
          <Link
            href="/quiz/"
            className="shrink-0 rounded-full bg-space-950 px-6 py-3 font-medium text-white transition-colors hover:bg-space-800"
          >
            Start the finder
          </Link>
        </div>
      </section>
    </>
  )
}
