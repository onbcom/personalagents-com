'use server'

/**
 * The two things a visitor may ask for from a finder result.
 *
 * Both follow the pattern src/app/newsletter/actions.ts established: bound
 * directly to a `<form action={...}>` in a server component, so /quiz/ keeps
 * its `metadata` export and both forms still work with JavaScript disabled,
 * with the outcome communicated by redirecting back with a status parameter.
 *
 * These actions are deliberately thin. Every rule that matters — consent,
 * ownership, the honeypot, the rate limit, what may be quoted, and what may be
 * claimed about delivery — lives in src/lib/recommendation/followups.ts, where
 * it is unit-tested directly. A server action is reachable by POST without the
 * page that renders it, so nothing security-relevant may exist only here.
 *
 * The status parameters are underscore-prefixed because /quiz/ scores the rest
 * of its query string as rubric answers; see `RESERVED_QUERY_PREFIX` in
 * page.tsx and the criterion-key rule in src/lib/recommendation/rubric.ts.
 */
import { headers } from 'next/headers'
import { redirect } from 'next/navigation'
import {
  requestImplementationAssistance,
  requestRecommendationSummary,
} from '@/lib/recommendation/followups'

/**
 * Best-effort client identifier for rate limiting only. Never stored raw —
 * `checkRateLimit` hashes it with a server-held salt first.
 */
async function clientKey(): Promise<string> {
  const h = await headers()
  return h.get('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown'
}

/**
 * Rebuilds the answer query string from the hidden field the form carried, so
 * the visitor lands back on their own shortlist rather than an empty form.
 *
 * Reconstructed through `URLSearchParams` rather than echoed back verbatim:
 * the value is attacker-controllable, and echoing it into a `redirect()` target
 * unparsed is how a status parameter gets forged or a redirect gets pointed
 * somewhere else entirely. Reserved keys are dropped so a submitted string
 * cannot smuggle in a status the server did not decide.
 */
function answerQuery(raw: FormDataEntryValue | null): string {
  if (typeof raw !== 'string') return ''
  const source = new URLSearchParams(raw)
  const out = new URLSearchParams()
  for (const [key, value] of source) {
    if (key.startsWith('_')) continue
    out.append(key, value)
  }
  return out.toString()
}

function backTo(answers: string, param: string, status: string): string {
  const query = new URLSearchParams(answers)
  query.set(param, status)
  return `/quiz/?${query.toString()}`
}

function text(form: FormData, name: string): string {
  const value = form.get(name)
  return typeof value === 'string' ? value : ''
}

export async function requestSummaryAction(form: FormData): Promise<void> {
  const answers = answerQuery(form.get('_answers'))
  let status: string

  try {
    const result = await requestRecommendationSummary({
      sessionId: text(form, 'session_id'),
      accessToken: text(form, 'session_token'),
      email: text(form, 'email'),
      // An unchecked box is absent from the form data entirely, which is
      // exactly the "not given" this must read it as.
      summaryConsent: form.get('summary_consent') === 'yes',
      marketingOptIn: form.get('marketing_opt_in') === 'yes',
      honeypot: text(form, 'company_website'),
      clientKey: await clientKey(),
    })
    status = result.code
  } catch (error) {
    // `redirect()` throws its own control-flow error, which is why it is called
    // outside this try/catch rather than inside it.
    console.error('[quiz requestSummaryAction]', error)
    status = 'error'
  }

  redirect(backTo(answers, '_summary', status))
}

export async function requestAssistanceAction(form: FormData): Promise<void> {
  const answers = answerQuery(form.get('_answers'))
  let status: string

  try {
    const result = await requestImplementationAssistance({
      sessionId: text(form, 'session_id'),
      accessToken: text(form, 'session_token'),
      email: text(form, 'email'),
      contactConsent: form.get('contact_consent') === 'yes',
      notes: text(form, 'notes') || undefined,
      honeypot: text(form, 'company_website'),
      clientKey: await clientKey(),
    })
    status = result.code
  } catch (error) {
    console.error('[quiz requestAssistanceAction]', error)
    status = 'error'
  }

  redirect(backTo(answers, '_assist', status))
}
