/**
 * Download the approved VoiceGenie knowledge release as a file.
 *
 * A GET that returns the exact content Persia may speak from, so it is guarded
 * exactly as the packet route in ../../../research/[id]/packet/route.ts is,
 * and for the same reason: a route handler is reachable by URL without the
 * page that links to it ever rendering. Anything that is not "signed in,
 * a valid uuid, and a release that is currently the approved one" is a 404
 * rather than an explanation, so an unauthenticated caller probing release ids
 * learns nothing from the response about which exist.
 *
 * This handler makes no outbound network request. It reads one row and
 * returns it; loading the resulting file into VoiceGenie is a manual step
 * outside this application, by design — see @/lib/voice/knowledge.ts.
 */
import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import { currentOperator } from '@/lib/session'
import { currentApprovedRelease, exportApprovedRelease } from '@/lib/voice/knowledge'

export const dynamic = 'force-dynamic'

function notFound(): NextResponse {
  return new NextResponse('Not found', {
    status: 404,
    headers: { 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow' },
  })
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const operator = await currentOperator()
  if (!operator) {
    return NextResponse.redirect(new URL('/admin/sign-in/', request.url))
  }

  const { id } = await params
  if (!z.uuid().safeParse(id).success) return notFound()

  // Checked read-only, before the audited export below: the approved release
  // is a single, site-wide document, not one per id, so a request for any id
  // other than the currently approved one is refused exactly like a request
  // for an id that does not exist. Checking first means a mismatched id never
  // triggers an export — and its audit entry — for a release nobody asked for.
  let approved: Awaited<ReturnType<typeof currentApprovedRelease>>
  try {
    approved = await currentApprovedRelease()
  } catch (error) {
    console.error('[admin voice export]', error)
    return notFound()
  }
  if (!approved || approved.id !== id) return notFound()

  let exported: Awaited<ReturnType<typeof exportApprovedRelease>>
  try {
    exported = await exportApprovedRelease({ actorId: operator.id })
  } catch (error) {
    console.error('[admin voice export]', error)
    return notFound()
  }

  const filename = `voicegenie-knowledge-v${exported.version}-${exported.contentSha256.slice(0, 12)}.json`

  return new NextResponse(JSON.stringify(exported.release, null, 2), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="${filename}"`,
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow',
    },
  })
}
