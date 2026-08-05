import type { Metadata } from 'next'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { EvidenceNotice } from '@/components/page-header'
import { PERSONA_SLUGS, getPersona } from '@/data/personas'

export const dynamicParams = false

export function generateStaticParams() {
  return PERSONA_SLUGS.map((persona) => ({ persona }))
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ persona: string }>
}): Promise<Metadata> {
  const { persona: slug } = await params
  const persona = getPersona(slug)
  if (!persona) return {}

  return {
    title: `${persona.heading} | PersonalAgents.com`,
    description: persona.summary,
    alternates: { canonical: `/for/${persona.slug}/` },
  }
}

export default async function PersonaPage({
  params,
}: {
  params: Promise<{ persona: string }>
}) {
  const { persona: slug } = await params
  const persona = getPersona(slug)
  if (!persona) notFound()

  return (
    <>
      <header className="border-b border-space-200 bg-space-950">
        <div className="mx-auto max-w-6xl px-5 py-16 lg:py-20">
          <p className="font-mono text-xs uppercase tracking-[0.2em] text-kinetic-400">
            <Link href="/use-cases/" className="hover:text-kinetic-300">
              Use cases
            </Link>
            <span aria-hidden="true"> / </span>
            {persona.name}
          </p>
          <h1 className="mt-4 max-w-3xl text-4xl text-white sm:text-5xl">
            {persona.heading}
          </h1>
          <p className="mt-5 max-w-2xl text-lg text-space-300">
            {persona.summary}
          </p>
        </div>
      </header>

      <div className="mx-auto max-w-6xl px-5 py-16 lg:py-20">
        <div className="grid gap-12 lg:grid-cols-12">
          <div className="lg:col-span-7">
            <h2 className="text-2xl sm:text-3xl">The work in question</h2>
            <p className="mt-4 text-space-700">
              Before comparing products it helps to be specific about the tasks
              you would actually hand over. For this role those usually include:
            </p>
            <ul className="mt-7 space-y-4">
              {persona.workContexts.map((context) => (
                <li
                  key={context}
                  className="flex gap-4 border-l-2 border-kinetic-400 pl-5 text-space-700"
                >
                  {context}
                </li>
              ))}
            </ul>
          </div>

          <div className="lg:col-span-5">
            <EvidenceNotice>
              <p>
                This page does not name a winning platform, because no platform
                comparison has cleared verification yet. Recommending one from
                impressions would be exactly the practice this site exists to
                replace.
              </p>
              <p>
                What is below is a decision framework you can apply yourself. It
                stays useful regardless of which products exist next year.
              </p>
            </EvidenceNotice>
          </div>
        </div>

        <section className="mt-20">
          <h2 className="text-2xl sm:text-3xl">
            What to weigh, in this order
          </h2>
          <ol className="mt-10 space-y-px overflow-hidden rounded-card border border-space-200 bg-space-200">
            {persona.evaluationPriorities.map((priority, index) => (
              <li
                key={priority.title}
                className="grid gap-4 bg-white p-7 sm:grid-cols-12 sm:gap-8 sm:p-9"
              >
                <div className="sm:col-span-4">
                  <span className="font-mono text-sm text-kinetic-700">
                    {String(index + 1).padStart(2, '0')}
                  </span>
                  <h3 className="mt-2 text-lg">{priority.title}</h3>
                </div>
                <p className="text-space-700 sm:col-span-8">
                  {priority.detail}
                </p>
              </li>
            ))}
          </ol>
        </section>

        <section className="mt-20 grid gap-10 lg:grid-cols-12">
          <div className="lg:col-span-5">
            <h2 className="text-2xl sm:text-3xl">
              Constraints that rule options out
            </h2>
            <p className="mt-4 text-space-700">
              These are the limits that most often disqualify an otherwise
              capable tool for this role. Check them before you evaluate
              features, not after.
            </p>
          </div>
          <ul className="space-y-4 lg:col-span-7">
            {persona.constraints.map((constraint) => (
              <li
                key={constraint}
                className="rounded-card border border-space-200 bg-white p-6 text-space-700"
              >
                {constraint}
              </li>
            ))}
          </ul>
        </section>
      </div>

      <section className="border-y border-space-200 bg-white">
        <div className="mx-auto flex max-w-6xl flex-col gap-6 px-5 py-16 sm:flex-row sm:items-center sm:justify-between">
          <div className="max-w-xl">
            <h2 className="text-2xl sm:text-3xl">
              Work through it as a set of questions
            </h2>
            <p className="mt-3 text-space-700">
              The finder asks about your constraints and returns a shortlist
              with the reasoning shown — or tells you plainly that nothing
              verified fits yet.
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
