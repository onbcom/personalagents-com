import type { Metadata } from 'next'
import Link from 'next/link'
import { PageHeader } from '@/components/page-header'
import {
  IMPORTANCE_LEVELS,
  runFinder,
  type ImportanceLevel,
  type RubricDefinition,
} from '@/lib/recommendation'
import { requestAssistanceAction, requestSummaryAction } from './actions'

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

/**
 * Query keys this page uses for its own state rather than as rubric answers.
 * `parseAnswers` rejects any key that does not name a criterion — correctly, so
 * that a malformed answer is never guessed at — so the page's own parameters
 * have to be removed before scoring. src/lib/recommendation/rubric.ts refuses a
 * criterion key in this namespace, which is what keeps the two from colliding.
 */
const RESERVED_QUERY_PREFIX = '_'

function toEntries(
  searchParams: Record<string, string | string[] | undefined>,
): [string, string][] {
  const entries: [string, string][] = []
  for (const [key, value] of Object.entries(searchParams)) {
    if (key.startsWith(RESERVED_QUERY_PREFIX)) continue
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

/**
 * What each outcome is allowed to say.
 *
 * `sent` is the only wording that asserts delivery, and it is reachable only
 * from an Emailit success — `not_configured` and `provider_failed` say plainly
 * that nothing arrived, because a summary that was recorded but never sent is
 * not a summary the visitor received.
 */
const SUMMARY_STATUS: Record<string, { tone: 'ok' | 'error'; message: string }> = {
  sent: {
    tone: 'ok',
    message:
      'Sent. Check your inbox — the summary lists every claim behind your shortlist, with the date each was verified.',
  },
  already_sent: {
    tone: 'ok',
    message: 'This summary has already been sent to that address; it has not been sent twice.',
  },
  provider_not_configured: {
    tone: 'error',
    message:
      'Your request was recorded, but this deployment has no email provider configured, so nothing was sent. No summary has reached you.',
  },
  provider_failed: {
    tone: 'error',
    message:
      'Your request was recorded, but the email provider did not accept it, so nothing was sent. No summary has reached you.',
  },
  consent_required: {
    tone: 'error',
    message: 'Tick the box confirming we may email you this summary, and nothing is sent until you do.',
  },
  not_authorised: {
    tone: 'error',
    message:
      'That result could not be matched to this browser, so nothing was sent. Answer the questions again to get a fresh shortlist.',
  },
  rate_limited: { tone: 'error', message: 'Too many requests from this connection. Try again shortly.' },
  invalid: { tone: 'error', message: 'Check the address you entered and try again.' },
  error: { tone: 'error', message: 'Something went wrong and nothing was sent. Try again in a moment.' },
}

const ASSIST_STATUS: Record<string, { tone: 'ok' | 'error'; message: string }> = {
  received: {
    tone: 'ok',
    message:
      'Noted against this result. Nothing has been purchased, booked, or scheduled, and we cannot promise when or whether someone will follow up.',
  },
  consent_required: {
    tone: 'error',
    message: 'Tick the box confirming we may contact you about this, and nothing is recorded until you do.',
  },
  not_authorised: {
    tone: 'error',
    message: 'That result could not be matched to this browser, so nothing was recorded.',
  },
  rate_limited: { tone: 'error', message: 'Too many requests from this connection. Try again shortly.' },
  invalid: { tone: 'error', message: 'Check the address you entered and try again.' },
  error: { tone: 'error', message: 'Something went wrong and nothing was recorded. Try again in a moment.' },
}

function StatusNote({
  status,
  table,
}: {
  status: string | undefined
  table: Record<string, { tone: 'ok' | 'error'; message: string }>
}) {
  // An unrecognised value renders nothing rather than a generic reassurance:
  // the page must never imply an outcome it has not been told about.
  const result = status ? table[status] : undefined
  if (!result) return null
  return (
    <p
      role="status"
      data-testid={result.tone === 'ok' ? 'followup-ok' : 'followup-error'}
      className={`mt-4 text-sm ${result.tone === 'ok' ? 'text-kinetic-700' : 'text-red-700'}`}
    >
      {result.message}
    </p>
  )
}

/** The field a person never sees and a script fills in. */
function Honeypot() {
  return (
    <div aria-hidden="true" className="absolute left-[-9999px] h-px w-px overflow-hidden">
      <label htmlFor="company_website">Leave this field empty</label>
      <input id="company_website" name="company_website" type="text" tabIndex={-1} autoComplete="off" />
    </div>
  )
}

const FIELD_CLASS =
  'w-full rounded-card border border-space-300 bg-white px-4 py-3 text-space-950 placeholder:text-space-400 focus:border-space-950 focus:outline-none'

function FollowUps({
  session,
  answerQuery,
  summaryStatus,
  assistStatus,
}: {
  session: { sessionId: string; accessToken: string }
  answerQuery: string
  summaryStatus?: string
  assistStatus?: string
}) {
  // The token is rendered into the form rather than the URL: a query string
  // leaks through the Referer header, browser history, and any analytics that
  // sees the page URL, and this token is what proves ownership of the result.
  const identity = (
    <>
      <input type="hidden" name="session_id" value={session.sessionId} />
      <input type="hidden" name="session_token" value={session.accessToken} />
      <input type="hidden" name="_answers" value={answerQuery} />
      <Honeypot />
    </>
  )

  return (
    <section className="mt-16 grid gap-px overflow-hidden rounded-card border border-space-200 bg-space-200 lg:grid-cols-2">
      <div className="relative bg-white p-7 sm:p-9">
        <h2 className="text-xl sm:text-2xl">Have this shortlist emailed to you</h2>
        <p className="mt-4 text-sm text-space-700">
          The email repeats exactly what is on this page — the same claims, each
          with the date it was verified and a link to its source. It is built
          from the result you were just given, not generated fresh, and any
          claim withdrawn since is named as withheld rather than repeated.
        </p>
        <form action={requestSummaryAction} className="mt-6 space-y-4">
          {identity}
          <div>
            <label htmlFor="summary-email" className="text-sm font-medium text-space-900">
              Email address
            </label>
            <input
              id="summary-email"
              name="email"
              type="email"
              required
              maxLength={320}
              placeholder="you@example.com"
              className={`mt-2 ${FIELD_CLASS}`}
            />
          </div>
          <label className="flex items-start gap-3 text-sm text-space-700">
            <input
              type="checkbox"
              name="summary_consent"
              value="yes"
              required
              className="mt-1 accent-kinetic-600"
            />
            <span>Yes, email me this summary at that address.</span>
          </label>
          <label className="flex items-start gap-3 text-sm text-space-700">
            <input type="checkbox" name="marketing_opt_in" value="yes" className="mt-1 accent-kinetic-600" />
            <span>
              Separately, add me to the newsletter about what changed in the
              research record. Optional, and off unless you tick it — leaving it
              alone still gets you the summary.
            </span>
          </label>
          <button
            type="submit"
            className="rounded-full bg-space-950 px-6 py-3 font-medium text-white transition-colors hover:bg-space-800"
          >
            Email me the summary
          </button>
        </form>
        <StatusNote status={summaryStatus} table={SUMMARY_STATUS} />
      </div>

      <div className="relative bg-white p-7 sm:p-9">
        <h2 className="text-xl sm:text-2xl">Ask about help implementing it</h2>
        <p className="mt-4 text-sm text-space-700">
          A separate question, with its own permission. The setup service is not
          open yet — there is no price, nothing to pay, and nothing to book. This
          only records that you would like help, so it can be picked up if and
          when the service opens.
        </p>
        <form action={requestAssistanceAction} className="mt-6 space-y-4">
          {identity}
          <div>
            <label htmlFor="assist-email" className="text-sm font-medium text-space-900">
              Email address
            </label>
            <input
              id="assist-email"
              name="email"
              type="email"
              required
              maxLength={320}
              placeholder="you@example.com"
              className={`mt-2 ${FIELD_CLASS}`}
            />
          </div>
          <div>
            <label htmlFor="assist-notes" className="text-sm font-medium text-space-900">
              What you would want help with <span className="text-space-500">(optional)</span>
            </label>
            <textarea
              id="assist-notes"
              name="notes"
              rows={3}
              maxLength={2000}
              className={`mt-2 ${FIELD_CLASS}`}
            />
          </div>
          <label className="flex items-start gap-3 text-sm text-space-700">
            <input
              type="checkbox"
              name="contact_consent"
              value="yes"
              required
              className="mt-1 accent-kinetic-600"
            />
            <span>
              You may contact me about implementing this. I understand this is
              not a purchase and that a reply is not guaranteed.
            </span>
          </label>
          <button
            type="submit"
            className="rounded-full border border-space-300 px-6 py-3 font-medium text-space-900 transition-colors hover:bg-space-100"
          >
            Register interest
          </button>
        </form>
        <StatusNote status={assistStatus} table={ASSIST_STATUS} />
      </div>
    </section>
  )
}

export default async function QuizPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const resolvedSearchParams = await searchParams
  const answerEntries = toEntries(resolvedSearchParams)
  const run = await runFinder(answerEntries)
  const answerQuery = new URLSearchParams(answerEntries).toString()
  const summaryStatus = resolvedSearchParams._summary
  const assistStatus = resolvedSearchParams._assist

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

        {/*
          Offered only when the session was actually recorded. Without a stored
          session there is nothing to email that would not have to be rebuilt
          from scratch at send time — which is precisely what this feature
          exists not to do.
        */}
        {run.session ? (
          <FollowUps
            session={run.session}
            answerQuery={answerQuery}
            summaryStatus={typeof summaryStatus === 'string' ? summaryStatus : undefined}
            assistStatus={typeof assistStatus === 'string' ? assistStatus : undefined}
          />
        ) : null}
      </div>
    </>
  )
}
