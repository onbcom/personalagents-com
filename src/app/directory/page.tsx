/**
 * The platform directory.
 *
 * The directory lists a profile on exactly one condition: that the profile page
 * would render. It does not run a query of its own — it calls
 * `listPublicProfiles`, which applies the same predicate /agents/[slug]/
 * enforces, so this page cannot link to a URL that 404s.
 *
 * When there is nothing to list, the page says so in its own words rather than
 * showing an empty grid. That branch is also the degradation path: an
 * unreachable database yields an empty list, and a directory that quietly falls
 * back to explaining why it is empty is a better answer than one that 500s.
 */
import type { Metadata } from 'next'
import Link from 'next/link'
import { PageHeader } from '@/components/page-header'
import {
  listPublicProfiles,
  type PublicProfileSummary,
} from '@/lib/profile/public-page'

export const dynamic = 'force-dynamic'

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

/**
 * One profile, as much as a card may say about it.
 *
 * Deliberately no platform facts — no price, no capability, no score. Those
 * belong on the profile with their sources beside them; a card that summarised
 * them would be making the same unsourced statement the old rankings made, one
 * click earlier. What a card states is the evidence behind the page and how
 * current it is, which is a fact about this site rather than about the product.
 */
function ProfileCard({ profile }: { profile: PublicProfileSummary }) {
  return (
    <li className="bg-white p-6">
      <h3 className="text-lg">
        <Link
          href={profile.path}
          className="text-space-950 underline decoration-space-300 underline-offset-4 transition-colors hover:decoration-space-950"
        >
          {profile.name}
        </Link>
      </h3>
      {profile.vendor ? (
        <p className="mt-1 text-sm text-space-700">{profile.vendor}</p>
      ) : null}

      <dl className="mt-4 flex flex-wrap gap-x-8 gap-y-2 font-mono text-xs text-space-500">
        <div>
          <dt className="inline uppercase tracking-[0.16em]">Verified facts</dt>{' '}
          <dd className="inline text-space-950">{profile.factCount}</dd>
        </div>
        <div>
          <dt className="inline uppercase tracking-[0.16em]">Sources</dt>{' '}
          <dd className="inline text-space-950">{profile.sourceCount}</dd>
        </div>
        {profile.newestVerifiedLabel ? (
          <div>
            <dt className="inline uppercase tracking-[0.16em]">Last verified</dt>{' '}
            <dd className="inline text-space-950">{profile.newestVerifiedLabel}</dd>
          </div>
        ) : null}
      </dl>

      {/* Stated here, not only on the profile. A visitor choosing which page to
          open is entitled to know that one of them is holding facts back. */}
      {profile.withheldConflictCount > 0 ? (
        <p className="mt-4 border-t border-space-200 pt-4 text-sm text-space-700">
          {profile.withheldConflictCount}{' '}
          {profile.withheldConflictCount === 1 ? 'fact is' : 'facts are'} withheld on
          this profile because two captured sources disagree.
        </p>
      ) : null}
    </li>
  )
}

export default async function DirectoryPage() {
  const profiles = await listPublicProfiles()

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
            {profiles.length > 0 ? (
              <>
                <h2 className="text-2xl sm:text-3xl">
                  {profiles.length === 1
                    ? 'One platform has completed verification'
                    : `${profiles.length} platforms have completed verification`}
                </h2>
                <div className="mt-5 space-y-4 text-space-700">
                  <p>
                    Each profile below publishes only claims that a human
                    reviewed against a captured source. Platforms appear here
                    one at a time, as their claims clear review — the list is
                    not a ranking, and its order carries no judgement.
                  </p>
                </div>

                <ul className="mt-9 space-y-px overflow-hidden rounded-card border border-space-200 bg-space-200">
                  {profiles.map((profile) => (
                    <ProfileCard key={profile.slug} profile={profile} />
                  ))}
                </ul>
              </>
            ) : (
              <>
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
              </>
            )}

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
                  <p className="font-mono text-xs text-kinetic-700">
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
