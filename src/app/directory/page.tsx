import type { Metadata } from 'next'
import Link from 'next/link'
import { PageHeader } from '@/components/page-header'

export const metadata: Metadata = {
  title: 'Personal AI agent platform directory | PersonalAgents.com',
  description:
    'The directory of personal AI agent platforms. Each profile publishes only facts traced to a captured source, with the date each was last verified.',
  alternates: { canonical: '/directory/' },
}

const PUBLICATION_STEPS = [
  {
    title: 'Research',
    detail:
      'A platform is researched against its own published documentation, terms, and pricing pages.',
  },
  {
    title: 'Atomic claims',
    detail:
      'Each individual fact is recorded as a separate claim, attached to the exact source it came from.',
  },
  {
    title: 'Source capture',
    detail:
      'The source page is captured and checksummed, so the evidence survives the vendor editing or deleting it.',
  },
  {
    title: 'Review',
    detail:
      'A human reviews each claim against its captured source and approves, rejects, or flags it.',
  },
  {
    title: 'Publication',
    detail:
      'A profile publishes only once its claims are approved. Unapproved, rejected, stale, or conflicting claims are withheld — the page fails closed.',
  },
] as const

export default function DirectoryPage() {
  return (
    <>
      <PageHeader
        eyebrow="Directory"
        title="Platform directory"
        standfirst="Profiles of personal AI agent platforms, where every stated fact is traceable to a captured source and carries the date it was last verified."
      />

      <div className="mx-auto max-w-6xl px-5 py-16 lg:py-20">
        <div className="grid gap-12 lg:grid-cols-12">
          <div className="lg:col-span-7">
            <h2 className="text-2xl sm:text-3xl">
              The directory is empty, and that is deliberate
            </h2>
            <div className="mt-5 space-y-4 text-space-700">
              <p>
                No platform profile has completed verification yet, so none is
                published. Filling this page with plausible summaries drawn
                from marketing pages would take an afternoon, and it is
                precisely what this site was built to stop doing.
              </p>
              <p>
                The previous version of this site published platform rankings
                that no one could trace back to a source. Those have been
                withdrawn rather than carried across.
              </p>
              <p>
                Profiles will appear here individually as each one&rsquo;s
                claims clear review. In the meantime the guides below are
                useful without depending on any claim about a specific product.
              </p>
            </div>

            <div className="mt-9 flex flex-wrap gap-4">
              <Link
                href="/articles/best-ai-agent-platforms-2026/"
                className="rounded-full bg-space-950 px-6 py-3 font-medium text-white transition-colors hover:bg-space-800"
              >
                How to evaluate a platform
              </Link>
              <Link
                href="/methodology/"
                className="rounded-full border border-space-300 px-6 py-3 font-medium text-space-900 transition-colors hover:bg-space-100"
              >
                Our verification method
              </Link>
            </div>
          </div>

          <div className="lg:col-span-5">
            <h2 className="font-mono text-xs uppercase tracking-[0.16em] text-space-500">
              What a profile has to clear
            </h2>
            <ol className="mt-5 space-y-px overflow-hidden rounded-card border border-space-200 bg-space-200">
              {PUBLICATION_STEPS.map((step, index) => (
                <li key={step.title} className="bg-white p-6">
                  <p className="font-mono text-xs text-kinetic-600">
                    {String(index + 1).padStart(2, '0')}
                  </p>
                  <h3 className="mt-1 text-base">{step.title}</h3>
                  <p className="mt-1 text-sm text-space-700">{step.detail}</p>
                </li>
              ))}
            </ol>
          </div>
        </div>
      </div>
    </>
  )
}
