/**
 * Double opt-in confirmation endpoint.
 *
 * A GET handler is the one place in this project where taking a mutating
 * action on GET is acceptable: the whole point of a confirm link is that
 * clicking it (from an email client, with no form, no JavaScript) is what
 * confirms the subscription. `confirm()` (src/lib/email/subscriptions.ts) is
 * idempotent, so an email-scanner or link-preview bot pre-fetching this URL
 * before the visitor clicks it produces the same end state as the visitor's
 * own click — there is no second, different action a repeat request could
 * trigger, which is what makes this safe as a GET rather than the trap the
 * task description warns against.
 *
 * The raw token is never echoed back into the HTML response: this route only
 * ever renders one of two fixed, token-free messages.
 */
import { NextResponse, type NextRequest } from 'next/server'
import { confirm } from '@/lib/email/subscriptions'

export const dynamic = 'force-dynamic'

function page(title: string, body: string, status: number): NextResponse {
  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>${title} | PersonalAgents.com</title></head>
<body>
<main style="font-family: system-ui, sans-serif; max-width: 40rem; margin: 4rem auto; padding: 0 1.5rem;">
<h1>${title}</h1>
<p>${body}</p>
<p><a href="/newsletter/">Back to the newsletter page</a></p>
</main>
</body>
</html>`
  return new NextResponse(html, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  })
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const token = request.nextUrl.searchParams.get('token')
  if (!token) {
    return page('Missing confirmation link', 'This link is missing its confirmation token.', 400)
  }

  const result = await confirm(token)
  if (!result.ok) {
    return page(
      'Link expired',
      'This confirmation link is invalid or has expired. Sign up again from the newsletter page to get a new one.',
      400,
    )
  }

  return page('Subscription confirmed', 'Your subscription is confirmed. You can close this page.', 200)
}
