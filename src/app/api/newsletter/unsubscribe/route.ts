/**
 * Unsubscribe endpoint.
 *
 * Implemented as a GET, same as confirm, because an unsubscribe link that
 * only works via a POST form would be useless in the one place it needs to
 * work: a plain click from an email client. `unsubscribe()`
 * (src/lib/email/subscriptions.ts) is idempotent — the row ends up
 * 'unsubscribed' whether this fires once or many times, including from an
 * email scanner or link-preview bot pre-fetching the URL — so there is no
 * unsafe side effect a repeat GET can trigger that a single one could not.
 *
 * The raw token is never echoed back into the HTML response.
 */
import { NextResponse, type NextRequest } from 'next/server'
import { unsubscribe } from '@/lib/email/subscriptions'

export const dynamic = 'force-dynamic'

function page(title: string, body: string, status: number): NextResponse {
  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>${title} | PersonalAgents.com</title></head>
<body>
<main style="font-family: system-ui, sans-serif; max-width: 40rem; margin: 4rem auto; padding: 0 1.5rem;">
<h1>${title}</h1>
<p>${body}</p>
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
    return page('Missing link', 'This link is missing its token.', 400)
  }

  const result = await unsubscribe(token)
  if (!result.ok) {
    // Deliberately generic: this link is only ever valid or already-used,
    // and both cases end with the address off the list, so there is nothing
    // actionable to tell the visitor beyond that the link itself did not
    // resolve to a subscriber.
    return page('Link not recognised', 'This unsubscribe link is not valid.', 400)
  }

  return page('Unsubscribed', 'You have been removed from the newsletter list.', 200)
}
