'use server'

/**
 * Aileen launch-list sign-up server action.
 *
 * Mirrors src/app/newsletter/actions.ts's shape exactly: bound directly to a
 * plain `<form action={...}>` from a server component (src/app/aileen/page.tsx)
 * so that page keeps its `metadata` export and the form still works with
 * JavaScript disabled. The outcome is communicated back via `redirect()` to
 * the same page with a `status` query parameter.
 *
 * Adds one thing newsletter's action does not need: a honeypot field, using
 * the same field name (`company_website`) and same "reject silently as
 * invalid, never a fake success" rule as
 * src/lib/recommendation/followups.ts's gate() — a bot fills every field it
 * finds; a human never fills a field it cannot see.
 */
import { headers } from 'next/headers'
import { redirect } from 'next/navigation'
import { z } from 'zod'
import { checkRateLimit, subscribe } from '@/lib/email/subscriptions'

const EmailInput = z.string().trim().min(3).max(320)

/** One sign-up attempt window per identifier: generous for a real visitor, tight for a script. */
const LAUNCH_LIST_LIMIT = 5
const LAUNCH_LIST_WINDOW_SECONDS = 60 * 60

/**
 * Best-effort client identifier for rate limiting only — never stored raw
 * (see `checkRateLimit`, which hashes it with a server-held salt before it
 * touches the database).
 */
async function rateLimitKey(): Promise<string> {
  const h = await headers()
  const forwardedFor = h.get('x-forwarded-for')?.split(',')[0]?.trim()
  return `aileen_launch_list:${forwardedFor ?? 'unknown'}`
}

function text(form: FormData, name: string): string {
  const value = form.get(name)
  return typeof value === 'string' ? value : ''
}

type LaunchListStatus = 'sent' | 'invalid' | 'limited' | 'error'

export async function joinAileenLaunchListAction(form: FormData): Promise<void> {
  let status: LaunchListStatus = 'sent'

  try {
    // Honeypot first, and cheaply, before any I/O — same ordering rule
    // src/lib/recommendation/followups.ts documents for its own gate().
    const honeypot = text(form, 'company_website')
    if (honeypot.trim() !== '') {
      status = 'invalid'
    } else {
      const parsedEmail = EmailInput.safeParse(form.get('email'))
      if (!parsedEmail.success) {
        status = 'invalid'
      } else {
        const allowed = await checkRateLimit(
          await rateLimitKey(),
          LAUNCH_LIST_LIMIT,
          LAUNCH_LIST_WINDOW_SECONDS,
        )
        if (!allowed) {
          status = 'limited'
        } else {
          const result = await subscribe(parsedEmail.data, '/aileen/')
          status = result.ok ? 'sent' : 'invalid'
        }
      }
    }
  } catch (error) {
    // `redirect()` below throws its own control-flow error, which is why it
    // is called after this try/catch rather than inside it.
    console.error('[aileen joinAileenLaunchListAction]', error)
    status = 'error'
  }

  redirect(`/aileen/?status=${status}`)
}
