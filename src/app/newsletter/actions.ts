'use server'

/**
 * Newsletter sign-up server action.
 *
 * Bound directly to the form's `action` prop from a server component (see
 * src/app/newsletter/page.tsx) rather than driven through `useActionState`
 * from a client component. That keeps the page a plain server component,
 * which is what lets it keep its `metadata` export (a `'use client'` file
 * cannot export `metadata`) and means the form still works with JavaScript
 * disabled — Next's server actions support a native `<form action={...}>`
 * submission with a full navigation, which is all this page needs.
 *
 * Because nothing reads a returned value here, the outcome is communicated
 * back to the visitor via `redirect()` to this same page with a `status`
 * query parameter, which src/app/newsletter/page.tsx reads to render a
 * message.
 */
import { headers } from 'next/headers'
import { redirect } from 'next/navigation'
import { z } from 'zod'
import { checkRateLimit, subscribe } from '@/lib/email/subscriptions'

const EmailInput = z.string().trim().min(3).max(320)

/** One sign-up attempt window per identifier: generous for a real visitor, tight for a script. */
const SUBSCRIBE_LIMIT = 5
const SUBSCRIBE_WINDOW_SECONDS = 60 * 60

/**
 * Best-effort client identifier for rate limiting only — never stored raw
 * (see `checkRateLimit`, which hashes it with a server-held salt before it
 * touches the database). `x-forwarded-for` is set by Netlify's edge in
 * front of this deployment; falling back to a constant when absent (e.g.
 * running locally) still rate-limits, just as one shared bucket.
 */
async function rateLimitKey(): Promise<string> {
  const h = await headers()
  const forwardedFor = h.get('x-forwarded-for')?.split(',')[0]?.trim()
  return `newsletter_subscribe:${forwardedFor ?? 'unknown'}`
}

type SubscribeStatus = 'sent' | 'invalid' | 'limited' | 'error'

export async function subscribeAction(form: FormData): Promise<void> {
  let status: SubscribeStatus = 'sent'

  try {
    const parsedEmail = EmailInput.safeParse(form.get('email'))
    if (!parsedEmail.success) {
      status = 'invalid'
    } else {
      const allowed = await checkRateLimit(
        await rateLimitKey(),
        SUBSCRIBE_LIMIT,
        SUBSCRIBE_WINDOW_SECONDS,
      )
      if (!allowed) {
        status = 'limited'
      } else {
        const result = await subscribe(parsedEmail.data, '/newsletter/')
        status = result.ok ? 'sent' : 'invalid'
      }
    }
  } catch (error) {
    // `redirect()` below throws its own special control-flow error, which is
    // why it is called after this try/catch rather than inside it — catching
    // it here would swallow the redirect instead of letting Next perform it.
    console.error('[newsletter subscribeAction]', error)
    status = 'error'
  }

  redirect(`/newsletter/?status=${status}`)
}
