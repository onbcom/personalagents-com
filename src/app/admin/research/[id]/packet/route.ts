/**
 * Download the outstanding packet for one report.
 *
 * A GET that returns private research material, so it is guarded exactly as the
 * page is and for the same reason: a route handler is reachable by URL without
 * the page that links to it ever rendering, and "the link is only shown to
 * operators" protects nothing.
 *
 * The conditions match the page deliberately — manual mode, a live packet, and a
 * stored packet whose digest matches the report. Anything else is a 404 rather
 * than an explanation: an unauthenticated caller probing report ids should not
 * learn from the response which ones exist.
 */
import { NextResponse, type NextRequest } from 'next/server'
import { currentOperator } from '@/lib/session'
import {
  describeReportProgress,
  readOutstandingPacket,
  readResearchReportStatus,
} from '@/lib/research/status'

export const dynamic = 'force-dynamic'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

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
  if (!UUID.test(id)) return notFound()

  const report = await readResearchReportStatus(id)
  if (!report || report.processingMode !== 'manual' || !report.packetSha256) {
    return notFound()
  }

  const progress = describeReportProgress({
    intakeState: report.intakeState,
    jobStatus: report.jobStatus,
    attempts: report.attempts,
    maxAttempts: report.maxAttempts,
    leaseExpiresAt: report.leaseExpiresAt,
    packetSha256: report.packetSha256,
    packetPreparedAt: report.packetPreparedAt,
    supersededAt: report.supersededAt,
  })
  // `canSubmit` now also fails closed on the report's identity, so a packet for
  // a report that was held or replaced after it went out stops being
  // downloadable at the same moment the result stops being acceptable. The
  // conditions match the page, still, and for the original reason.
  if (!progress.canSubmit) return notFound()

  const packet = await readOutstandingPacket({
    jobId: report.jobId,
    packetSha256: report.packetSha256,
  })
  if (!packet) return notFound()

  const filename = `packet-${report.platformSlug}-${report.packetSha256.slice(0, 12)}.json`

  return new NextResponse(JSON.stringify(packet, null, 2), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="${filename}"`,
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow',
    },
  })
}
