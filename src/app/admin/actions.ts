'use server'

/**
 * Admin server actions.
 *
 * Three rules hold for every action in this file:
 *
 *   1. It calls `requireOperator()` (or `requirePublisher()`) first. A server
 *      action is a POST endpoint; the page that renders its form is not what
 *      protects it.
 *   2. Its input is parsed from FormData with Zod. FormData is untrusted input
 *      in exactly the way a JSON body is.
 *   3. It returns a plain, human-readable result. Errors are shown to the
 *      operator with enough detail to act on and logged in full server-side.
 */
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { requireOperator, requirePublisher } from '@/lib/session'
import {
  acceptJobResult,
  rejectJobResult,
  reviewClaim,
  setPlatformStatus,
  withdrawClaim,
} from '@/lib/evidence/review'
import { submitJobResult } from '@/lib/model-runtime/queue'

export type ActionState = { ok: boolean; message: string }

const Uuid = z.string().uuid()
const Reason = z.string().trim().min(3).max(2000)

/** Turns any thrown value into an operator-readable message, logging the rest. */
function toMessage(error: unknown, fallback: string): ActionState {
  console.error('[admin action]', error)
  if (error instanceof Error && 'code' in error) {
    const detail = (error as { detail?: unknown }).detail
    const suffix = Array.isArray(detail) ? `\n${detail.join('\n')}` : ''
    return { ok: false, message: `${error.message}${suffix}` }
  }
  return { ok: false, message: fallback }
}

export async function reviewClaimAction(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  try {
    const operator = await requireOperator()
    const claimId = Uuid.parse(form.get('claimId'))
    const decision = z
      .enum(['approved', 'rejected', 'needs_info'])
      .parse(form.get('decision'))
    const note = z.string().trim().max(2000).optional().parse(form.get('note') ?? undefined)

    await reviewClaim({ claimId, reviewerId: operator.id, decision, note })
    revalidatePath('/admin/claims/')
    return { ok: true, message: `Claim ${decision}.` }
  } catch (error) {
    return toMessage(error, 'Could not record the decision.')
  }
}

export async function withdrawClaimAction(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  try {
    const operator = await requireOperator()
    const claimId = Uuid.parse(form.get('claimId'))
    const reason = Reason.parse(form.get('reason'))

    await withdrawClaim({ claimId, actorId: operator.id, reason })
    revalidatePath('/admin/claims/')
    return { ok: true, message: 'Claim withdrawn. It remains in the record.' }
  } catch (error) {
    return toMessage(error, 'Could not withdraw the claim.')
  }
}

export async function acceptResultAction(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  try {
    const operator = await requireOperator()
    const resultId = Uuid.parse(form.get('resultId'))

    const outcome = await acceptJobResult({ resultId, reviewerId: operator.id })
    revalidatePath('/admin/')
    revalidatePath('/admin/claims/')
    return {
      ok: true,
      message: `Accepted. ${outcome.claimIds.length} claim(s) created, pending review.`,
    }
  } catch (error) {
    return toMessage(error, 'Could not accept the result.')
  }
}

export async function rejectResultAction(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  try {
    const operator = await requireOperator()
    const resultId = Uuid.parse(form.get('resultId'))
    const reason = Reason.parse(form.get('reason'))

    await rejectJobResult({ resultId, reviewerId: operator.id, reason })
    revalidatePath('/admin/')
    return { ok: true, message: 'Result rejected and the job re-queued.' }
  } catch (error) {
    return toMessage(error, 'Could not reject the result.')
  }
}

/**
 * The manual fallback intake.
 *
 * An operator pastes the JSON produced from a job brief. It goes through exactly
 * the same validation as a worker submission — see submitJobResult — so the
 * fallback cannot introduce a weaker standard of evidence than the primary path.
 */
export async function submitManualResultAction(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  try {
    const operator = await requireOperator()
    const jobId = Uuid.parse(form.get('jobId'))
    const raw = z.string().min(2).max(1_000_000).parse(form.get('payload'))

    let payload: unknown
    try {
      payload = JSON.parse(raw)
    } catch {
      return { ok: false, message: 'That is not valid JSON.' }
    }

    const outcome = await submitJobResult({
      jobId,
      payload,
      submittedVia: 'manual',
      submittedBy: operator.email,
    })
    revalidatePath('/admin/')
    return {
      ok: true,
      message: `Stored as version ${outcome.version} (sha256 ${outcome.payloadSha256.slice(0, 12)}…). It now needs review.`,
    }
  } catch (error) {
    return toMessage(error, 'Could not store the result.')
  }
}

export async function setPlatformStatusAction(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  try {
    // Publication is the one action a reviewer may not take on their own.
    const operator = await requirePublisher()
    const platformId = Uuid.parse(form.get('platformId'))
    const status = z
      .enum(['draft', 'in_review', 'published', 'withdrawn'])
      .parse(form.get('status'))

    await setPlatformStatus({ platformId, status, actorId: operator.id })
    revalidatePath('/admin/')
    return { ok: true, message: `Platform is now ${status}.` }
  } catch (error) {
    return toMessage(error, 'Could not change the platform status.')
  }
}
