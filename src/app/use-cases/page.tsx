import type { Metadata } from 'next'
import Link from 'next/link'
import { PageHeader } from '@/components/page-header'
import { PERSONAS } from '@/data/personas'

export const metadata: Metadata = {
  title: 'AI agent use cases by role | PersonalAgents.com',
  description:
    'How the evaluation questions change by role. Each page sets out the work involved, what to weigh when comparing platforms, and the constraints that rule options out.',
  alternates: { canonical: '/use-cases/' },
}

export default function UseCasesPage() {
  return (
    <>
      <PageHeader
        eyebrow="By role"
        title="Use cases by role"
        standfirst="The right personal agent depends less on the feature list than on what you are allowed to connect it to. These pages start from the constraints."
      />

      <div className="mx-auto max-w-6xl px-5 py-16 lg:py-20">
        <ul className="grid gap-px overflow-hidden rounded-card border border-space-200 bg-space-200 sm:grid-cols-2">
          {PERSONAS.map((persona) => (
            <li key={persona.slug} className="bg-white">
              <Link
                href={`/for/${persona.slug}/`}
                className="group flex h-full flex-col p-7 transition-colors hover:bg-space-50"
              >
                <h2 className="text-xl group-hover:text-kinetic-700">
                  {persona.name}
                </h2>
                <p className="mt-3 text-space-700">{persona.summary}</p>
                <p className="mt-5 font-mono text-xs uppercase tracking-[0.14em] text-kinetic-600">
                  Read the guide
                </p>
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </>
  )
}
