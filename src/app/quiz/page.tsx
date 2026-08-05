import type { Metadata } from 'next'
import Link from 'next/link'
import { PageHeader } from '@/components/page-header'
import {
  IMPORTANCE_LEVELS,
  runFinder,
  type ImportanceLevel,
  type RubricDefinition,
} from '@/lib/recommendation'

// The finder reads Postgres on every request (the rubric can change, and new
// claims are approved continuously), so this page cannot be statically
// generated, and it must not throw when DATABASE_URL is unset — `runFinder`
// catches that and returns the 'unavailable' state instead.
export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: 'Find the right personal AI agent | PersonalAgents.com',
  description:
    'Answer a short set of questions about how you work and what you are allowed to connect. The finder returns a shortlist with its reasoning shown, or tells you nothing verified fits yet.',
  alternates: { canonical: '/quiz/' },
}

const IMPORTANCE_COPY: Record<ImportanceLevel, string> = {
  skip: 'Not a factor for me',
  nice_to_have: 'Nice to have',
  important: 'Important',
  required: 'Very important',
}

function toEntries(
  searchParams: Record<string, string | string[] | undefined>,
): [string, string][] {
  const entries: [string, string][] = []
  for (const [key, value] of Object.entries(searchParams)) {
    // A GET form built from single-value radio inputs never produces an
    // array; a stray array-valued param is treated as absent rather than
    // guessed at, consistent with parseAnswers rejecting rather than
    // coercing anything it cannot make unambiguous sense of.
    if (typeof value === 'string') entries.push([key, value])
  }
  return entries
}

function QuestionForm({ rubric }: { rubric: RubricDefinition }) {
  return (
    <form method="get" action="/quiz/" className="space-y-8">
      {rubric.criteria.map((criterion) => (
        <fieldset
          key={criterion.key}
          className="rounded-card border border-space-200 bg-white p-6"
        >
          <legend className="px-1 text-base font-medium text-space-900">
            {criterion.label}
          </legend>
          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            {IMPORTANCE_LEVELS.map((level) => (
              <label
                key={level}
                className="flex items-center gap-3 rounded-card border border-space-200 px-4 py-3 text-sm text-space-700 hover:bg-space-100"
              >
                <input
                  type="radio"
                  name={criterion.key}
                  value={level}
                  defaultChecked={level === 'skip'}
                  className="accent-kinetic-600"
                />
                {IMPORTANCE_COPY[level]}
              </label>
            ))}
          </div>
        </fieldset>
      ))}

      <button
        type="submit"
        className="rounded-full bg-space-950 px-6 py-3 font-medium text-white transition-colors hover:bg-space-800"
      >
        See my shortlist
      </button>
    </form>
  )
}

export default async function QuizPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const resolvedSearchParams = await searchParams
  const run = await runFinder(toEntries(resolvedSearchParams))

  if (run.status === 'unavailable') {
    return (
      <>
        <PageHeader
          eyebrow="Finder"
          title="Find the right agent for how you work"
          standfirst="A short set of questions about your constraints, scored against verified platform claims — with every step of the reasoning visible."
        />
        <div className="mx-auto max-w-6xl px-5 py-16 lg:py-20">
          <div className="max-w-2xl">
            <h2 className="text-2xl sm:text-3xl">Not available right now</h2>
            <div className="mt-5 space-y-4 text-space-700">
              <p>
                The finder scores platforms against verified claims, and it
                could not reach that research record just now. Rather than
                guess, it returns nothing.
              </p>
              <p>
                This is either because the research database is still being
                built out, or because of a temporary connection problem. Try
                again shortly, or read how verification works while you wait.
              </p>
            </div>
            <div className="mt-9 flex flex-wrap gap-4">
              <Link
                href="/use-cases/"
                className="rounded-full bg-space-950 px-6 py-3 font-medium text-white transition-colors hover:bg-space-800"
              >
                Browse the role guides
              </Link>
              <Link
                href="/methodology/"
                className="rounded-full border border-space-300 px-6 py-3 font-medium text-space-900 transition-colors hover:bg-space-100"
              >
                How verification works
              </Link>
            </div>
          </div>
        </div>
      </>
    )
  }

  if (run.status === 'unanswered') {
    return (
      <>
        <PageHeader
          eyebrow="Finder"
          title="Find the right agent for how you work"
          standfirst="Rate how much each factor matters to you. Anything left on 'Not a factor for me' is left out of your score entirely — it is never counted against a platform."
        />
        <div className="mx-auto max-w-6xl px-5 py-16 lg:py-20">
          <div className="grid gap-12 lg:grid-cols-12">
            <div className="lg:col-span-7">
              {run.error ? (
                <p className="mb-6 rounded-card border border-space-200 bg-white p-5 text-sm text-space-700">
                  Your last answers could not be read ({run.error}), so the
                  form below has been reset.
                </p>
              ) : null}
              <QuestionForm rubric={run.rubric} />
            </div>
            <div className="lg:col-span-5">
              <h2 className="font-mono text-xs uppercase tracking-[0.16em] text-space-500">
                What it will do
              </h2>
              <dl className="mt-5 space-y-px overflow-hidden rounded-card border border-space-200 bg-space-200">
                <div className="bg-white p-6">
                  <dt className="text-base">The reasoning is shown</dt>
                  <dd className="mt-1 text-sm text-space-700">
                    Every option comes with the verified claim behind each
                    factor, cited by source. If a platform has no verified
                    answer for something you asked about, that is shown too —
                    not folded into the score as a failure.
                  </dd>
                </div>
                <div className="bg-white p-6">
                  <dt className="text-base">Nothing is ranked by payment</dt>
                  <dd className="mt-1 text-sm text-space-700">
                    The scoring code has no field for commercial or referral
                    data — not as a policy, but because the query that loads
                    platforms never selects one.
                  </dd>
                </div>
                <div className="bg-white p-6">
                  <dt className="text-base">It will tell you when nothing fits</dt>
                  <dd className="mt-1 text-sm text-space-700">
                    The finder returns at most three options and is permitted
                    to return none. An empty result is a real answer, not a
                    failure to produce one.
                  </dd>
                </div>
              </dl>
            </div>
          </div>
        </div>
      </>
    )
  }

  // run.status === 'answered'
  const { result } = run
  return (
    <>
      <PageHeader
        eyebrow="Finder"
        title="Your shortlist"
        standfirst={
          result.options.length > 0
            ? 'Ranked by your answers against verified claims. Every factor below links to the claim and source that produced it.'
            : 'No platform in the verified research record has enough evidence to answer what you asked about.'
        }
      />
      <div className="mx-auto max-w-6xl px-5 py-16 lg:py-20">
        {result.options.length === 0 ? (
          <div className="max-w-2xl">
            <p className="text-space-700">
              This can mean the platforms we have verified so far do not have
              approved claims for the factors you marked as mattering, or that
              the research record does not yet cover this ground at all. Either
              way, the finder says nothing rather than guessing.
            </p>
            <div className="mt-9 flex flex-wrap gap-4">
              <Link
                href="/quiz/"
                className="rounded-full bg-space-950 px-6 py-3 font-medium text-white transition-colors hover:bg-space-800"
              >
                Try different answers
              </Link>
              <Link
                href="/methodology/"
                className="rounded-full border border-space-300 px-6 py-3 font-medium text-space-900 transition-colors hover:bg-space-100"
              >
                How verification works
              </Link>
            </div>
          </div>
        ) : (
          <div className="space-y-8">
            {result.options.map((option, index) => (
              <article
                key={option.platformId}
                className="rounded-card border border-space-200 bg-white p-7 sm:p-9"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-3">
                  <h2 className="text-2xl">
                    <span className="mr-3 font-mono text-sm text-kinetic-700">
                      {String(index + 1).padStart(2, '0')}
                    </span>
                    {option.platformName}
                  </h2>
                  <span className="font-mono text-sm text-space-500">
                    match {Math.round(option.score * 100)}%
                  </span>
                </div>
                <ul className="mt-6 space-y-4">
                  {option.criteria.map((entry) => (
                    <li
                      key={entry.key}
                      className="border-l-2 border-kinetic-400 pl-5 text-sm"
                    >
                      <p className="font-medium text-space-900">{entry.label}</p>
                      {entry.matched ? (
                        <p className="mt-1 text-space-700">
                          {entry.statement}{' '}
                          <a
                            href={entry.sourceUrl}
                            className="text-kinetic-700 underline underline-offset-4 hover:text-kinetic-800"
                          >
                            source
                          </a>
                        </p>
                      ) : (
                        <p className="mt-1 text-space-500">{entry.reason}</p>
                      )}
                    </li>
                  ))}
                </ul>
              </article>
            ))}
            <Link
              href="/quiz/"
              className="inline-block font-medium text-kinetic-700 underline underline-offset-4 hover:text-kinetic-800"
            >
              Start over
            </Link>
          </div>
        )}
      </div>
    </>
  )
}
