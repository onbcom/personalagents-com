/**
 * The public platform profile.
 *
 * Deliberately thin. Every decision about what may appear — which facts, which
 * disclosures, which links — is made in @/lib/profile/public-page, which is
 * unit-tested; this file turns the resulting view model into markup and does
 * nothing else. There is no data access here beyond `loadPublicProfile`, and no
 * branch that can add a statement the view model did not already sanction.
 *
 * Rendered per request rather than at build time. The revision is immutable,
 * but §10.5's request-time safety layer is not: a fact inside an approved
 * revision can pass its re-verification date while that revision is still
 * active, and a page cached at build time would keep showing it.
 */
import type { Metadata } from 'next'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import {
  loadPublicProfile,
  profilePath,
  type PublicProfileFact,
  type PublicProfileNotice,
  type PublicProfileView,
} from '@/lib/profile/public-page'

export const dynamic = 'force-dynamic'

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>
}): Promise<Metadata> {
  const { slug } = await params
  const profile = await loadPublicProfile(slug)

  // An unpublished profile gets no title and no canonical. Emitting either
  // would describe a page that does not exist.
  if (!profile) return { robots: { index: false, follow: false } }

  const vendor = profile.vendor ? ` by ${profile.vendor}` : ''

  return {
    title: `${profile.name} — verified platform profile`,
    description:
      `What is publicly confirmed about ${profile.name}${vendor}: ` +
      `${profile.evidence.factCount} verified facts, each traced to a captured source ` +
      `and dated. Last published ${profile.publishedLabel}.`,
    alternates: { canonical: profilePath(profile.slug) },
  }
}

// ---------------------------------------------------------------------------

/**
 * Disclosures are typographic, not chromatic.
 *
 * These are not alerts and should not read as an error state — a withheld fact
 * is the evidence model working. The kind is carried by a small mono label, the
 * same device the rest of the site uses for technical annotation, rather than
 * by a coloured bar down the side of a card.
 */
function NoticeList({ notices }: { notices: PublicProfileNotice[] }) {
  if (notices.length === 0) return null

  return (
    <section aria-labelledby="disclosures" className="mt-12">
      <h2
        id="disclosures"
        className="font-mono text-xs uppercase tracking-[0.16em] text-space-500"
      >
        What this page is not showing
      </h2>
      <ul className="mt-4 space-y-px overflow-hidden rounded-card border border-space-200 bg-space-200">
        {notices.map((notice) => (
          <li key={notice.kind} className="bg-white p-6">
            <p className="font-medium text-space-950">{notice.title}</p>
            <p className="mt-1 text-sm text-space-700">{notice.detail}</p>
          </li>
        ))}
      </ul>
    </section>
  )
}

function Fact({ fact }: { fact: PublicProfileFact }) {
  return (
    <li className="border-t border-space-200 py-6 first:border-t-0 first:pt-0">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h4 className="font-mono text-xs uppercase tracking-[0.12em] text-space-500">
          {fact.label}
        </h4>
        {fact.value ? (
          <p className="font-mono text-sm text-kinetic-800">{fact.value}</p>
        ) : null}
      </div>

      <p className="mt-2 text-space-800">{fact.statement}</p>

      <p className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-space-600">
        <a
          href={fact.sourceUrl}
          rel="nofollow noopener"
          className="text-kinetic-700 underline underline-offset-2 hover:text-kinetic-800"
        >
          {fact.sourceTitle ?? fact.sourceHost}
        </a>
        {fact.sourcePublisher ? (
          <span className="text-space-500">{fact.sourcePublisher}</span>
        ) : null}
        <span aria-hidden="true" className="text-space-300">
          ·
        </span>
        <span>
          Verified{' '}
          <time dateTime={fact.verifiedAt}>{fact.verifiedLabel}</time>
        </span>
        {fact.freshness === 'expiring' ? (
          <span className="rounded-full bg-space-100 px-2 py-0.5 font-mono text-xs text-space-700">
            Re-check due {fact.expiresLabel}
          </span>
        ) : null}
      </p>
    </li>
  )
}

function Sections({ profile }: { profile: PublicProfileView }) {
  return (
    <div className="mt-12 space-y-10">
      {profile.sections.map((section) => (
        <section key={section.key} aria-labelledby={`section-${section.key}`}>
          <h3
            id={`section-${section.key}`}
            className="text-xl sm:text-2xl"
          >
            {section.title}
          </h3>

          {section.hasFacts ? (
            <ul className="mt-5 rounded-card border border-space-200 bg-white px-7 py-6">
              {section.facts.map((fact) => (
                <Fact key={fact.claimId} fact={fact} />
              ))}
            </ul>
          ) : (
            <p className="mt-4 text-space-600">
              {section.unknownText}{' '}
              <span className="text-space-500">
                Absence of documentation is not evidence that a feature does not
                exist.
              </span>
            </p>
          )}

          {section.withheldCount > 0 ? (
            <p className="mt-3 text-sm text-space-600">
              {section.withheldCount}{' '}
              {section.withheldCount === 1 ? 'fact is' : 'facts are'} withheld
              from this section pending re-verification.
            </p>
          ) : null}
        </section>
      ))}
    </div>
  )
}

function Sources({ profile }: { profile: PublicProfileView }) {
  return (
    <section aria-labelledby="sources" className="mt-16">
      <h2 id="sources" className="text-2xl sm:text-3xl">
        Sources
      </h2>
      <p className="mt-3 max-w-2xl text-space-700">
        Every fact above comes from one of these pages. Each was captured and
        checksummed when it was read, so the evidence survives the vendor
        editing or removing it.
      </p>

      <ol className="mt-6 space-y-px overflow-hidden rounded-card border border-space-200 bg-space-200">
        {profile.sources.map((source) => (
          <li key={source.url} className="bg-white p-6">
            <a
              href={source.url}
              rel="nofollow noopener"
              className="font-medium text-kinetic-700 underline underline-offset-2 hover:text-kinetic-800"
            >
              {source.title ?? source.url}
            </a>
            <p className="mt-1 text-sm text-space-600">
              {source.publisher ? `${source.publisher} · ` : ''}
              {source.host}
              <span aria-hidden="true"> · </span>
              Captured{' '}
              <time dateTime={source.capturedAt}>{source.capturedLabel}</time>
              <span aria-hidden="true"> · </span>
              {source.claimCount}{' '}
              {source.claimCount === 1 ? 'fact' : 'facts'}
            </p>
            <p className="mt-2 font-mono text-xs break-all text-space-500">
              sha256 {source.contentSha256}
            </p>
          </li>
        ))}
      </ol>
    </section>
  )
}

function EvidenceSummary({ profile }: { profile: PublicProfileView }) {
  const rows = [
    ['Verified facts published', String(profile.evidence.factCount)],
    ['Distinct sources', String(profile.evidence.sourceCount)],
    ['Most recent verification', profile.evidence.newestVerifiedLabel ?? '—'],
    ['Oldest verification', profile.evidence.oldestVerifiedLabel ?? '—'],
    ['Profile published', profile.publishedLabel],
  ] as const

  return (
    <aside className="rounded-card border border-space-200 bg-white p-7">
      <h2 className="font-mono text-xs uppercase tracking-[0.16em] text-space-500">
        Evidence behind this profile
      </h2>
      <dl className="mt-5 space-y-3 text-sm">
        {rows.map(([term, value]) => (
          <div key={term} className="flex justify-between gap-4">
            <dt className="text-space-600">{term}</dt>
            <dd className="text-right font-medium text-space-950">{value}</dd>
          </div>
        ))}
      </dl>

      <p className="mt-6 border-t border-space-200 pt-5 text-sm text-space-600">
        This page states only what a captured source supports. It carries no
        verdict, ranking, or recommendation, because no reviewer has recorded
        one for this platform.
      </p>

      <div className="mt-5 space-y-2 text-sm">
        <Link
          href="/methodology/"
          className="block text-kinetic-700 underline underline-offset-2 hover:text-kinetic-800"
        >
          How these facts are verified
        </Link>
        <Link
          href="/corrections/"
          className="block text-kinetic-700 underline underline-offset-2 hover:text-kinetic-800"
        >
          Report an error in this profile
        </Link>
      </div>

      <p className="mt-6 font-mono text-xs break-all text-space-400">
        revision {profile.revisionId}
      </p>
    </aside>
  )
}

// ---------------------------------------------------------------------------

export default async function AgentProfilePage({
  params,
}: {
  params: Promise<{ slug: string }>
}) {
  const { slug } = await params
  const profile = await loadPublicProfile(slug)
  if (!profile) notFound()

  return (
    <>
      <header className="border-b border-space-200 bg-space-950">
        <div className="mx-auto max-w-6xl px-5 py-16 lg:py-20">
          <p className="font-mono text-xs uppercase tracking-[0.2em] text-kinetic-400">
            Platform profile
          </p>
          <h1 className="mt-4 max-w-3xl text-4xl text-white sm:text-5xl">
            {profile.name}
          </h1>
          <p className="mt-5 max-w-2xl text-lg text-space-300">
            {profile.vendor ? `${profile.vendor}. ` : ''}
            {profile.evidence.factCount} publicly confirmed{' '}
            {profile.evidence.factCount === 1 ? 'fact' : 'facts'}, each traced
            to a captured source and dated. Anything not listed here is not
            something we can currently support.
          </p>
          {profile.homepageUrl ? (
            <p className="mt-6 text-sm">
              <a
                href={profile.homepageUrl}
                rel="nofollow noopener"
                className="text-kinetic-400 underline underline-offset-2 hover:text-kinetic-300"
              >
                {profile.homepageUrl}
              </a>
            </p>
          ) : null}
        </div>
      </header>

      <div className="mx-auto max-w-6xl px-5 py-16 lg:py-20">
        <div className="grid gap-12 lg:grid-cols-12">
          <div className="lg:col-span-8">
            <h2 className="text-2xl sm:text-3xl">What is publicly confirmed</h2>
            <p className="mt-3 max-w-2xl text-space-700">
              Each statement below was read from the source linked beside it and
              approved by a reviewer against that captured source.
            </p>

            <NoticeList notices={profile.notices} />
            <Sections profile={profile} />
            <Sources profile={profile} />
          </div>

          <div className="lg:col-span-4">
            <div className="lg:sticky lg:top-8">
              <EvidenceSummary profile={profile} />
            </div>
          </div>
        </div>
      </div>
    </>
  )
}
