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
import { resolveConflict } from '@/lib/evidence/publication'
import { submitJobResult } from '@/lib/model-runtime/queue'
import {
  createProfileRevision,
  publishProfileRevision,
  rollbackProfile,
} from '@/lib/profile/revisions'
import {
  matchesPublishConfirmation,
  platformSlugById,
  publishConfirmationHint,
  publishConfirmationTarget,
} from '@/lib/profile/publish-review'

/**
 * How a result should READ, when `ok` alone would misreport it.
 *
 * `ok` answers "did the request go through", which is not the same question as
 * "did what the operator submitted get recorded". An intake that succeeds and
 * discards the bytes is `ok: true` and is not a success; rendering it green
 * makes the colour contradict the sentence beside it. 'warning' is for exactly
 * that — the system did its job and the submission did not land.
 *
 * Omitted means the original behaviour: green on `ok`, red otherwise.
 */
export type MessageTone = 'success' | 'warning' | 'error'

export type ActionState = { ok: boolean; message: string; tone?: MessageTone }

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

// ---------------------------------------------------------------------------
// Conflicts
// ---------------------------------------------------------------------------

/** A sha256 digest as `conflictStateToken` produces it. */
const StateToken = z.string().regex(/^[0-9a-f]{64}$/)

/**
 * Closes a conflict between two claims that disagree.
 *
 * `requireOperator`, not `requirePublisher`: resolving a conflict approves
 * nothing and publishes nothing — see `resolveConflict` — and the most it does
 * to a claim is withdraw it, which `withdrawClaimAction` already entrusts to a
 * reviewer. Requiring the publisher role here would mean the person who reads
 * the evidence is not the person allowed to say what it shows.
 *
 * The choice names a side rather than a claim id, and the id is resolved from
 * the conflict row inside the transaction, so this action cannot be made to
 * withdraw a claim that has nothing to do with the conflict. The state token is
 * passed through byte for byte: it is the operator's assertion about which
 * evidence they read, and rewriting or regenerating it here would answer the
 * question the core is asking.
 */
export async function resolveConflictAction(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  try {
    const operator = await requireOperator()
    const conflictId = Uuid.parse(form.get('conflictId'))
    const choice = z
      .enum(['withdraw_a', 'withdraw_b', 'keep_both'])
      .parse(form.get('choice'))
    const resolution = Reason.parse(form.get('reason'))
    const expectedStateToken = StateToken.parse(form.get('stateToken'))

    const outcome = await resolveConflict({
      conflictId,
      resolvedBy: operator.id,
      resolution,
      choice,
      expectedStateToken,
    })

    // Only admin surfaces. A visitor reads a frozen revision document, so
    // closing a conflict changes nothing public until a new revision is built
    // and a person approves it.
    revalidatePath('/admin/conflicts/')
    revalidatePath(`/admin/conflicts/${conflictId}/`)
    revalidatePath('/admin/')

    return {
      ok: true,
      message: outcome.withdrawnClaimId
        ? 'Conflict closed. The losing claim is withdrawn and stays in the record; ' +
          'the other one is unchanged and still needs review like any other.'
        : 'Conflict closed with both claims kept. Neither was changed.',
    }
  } catch (error) {
    return toMessage(error, 'Could not close the conflict.')
  }
}

// ---------------------------------------------------------------------------
// Publication
// ---------------------------------------------------------------------------

/**
 * Refreshes the surfaces a publication or reversal changes.
 *
 * Called only after the pointer has already moved, and deliberately tolerant of
 * failure: a cache hint that could not be issued is not a reason to tell an
 * operator that a publication which did happen did not.
 */
function revalidatePublicSurfaces(slug: string | null): void {
  try {
    if (slug) revalidatePath(`/agents/${slug}/`)
    revalidatePath('/directory/')
    revalidatePath('/sitemap.xml')
    revalidatePath('/admin/')
  } catch (error) {
    console.error('[admin action] revalidation failed after a pointer change', error)
  }
}

/**
 * Builds a draft revision from a platform's currently publishable claims.
 *
 * Publishes nothing. `createProfileRevision` always produces a draft, because
 * creating and activating in one step would let a profile reach the public
 * without a person having read it — which is the thing this pipeline exists to
 * prevent — so the message here must not imply otherwise.
 */
export async function createProfileRevisionAction(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  try {
    const operator = await requirePublisher()
    const platformId = Uuid.parse(form.get('platformId'))

    const outcome = await createProfileRevision({ platformId, actorId: operator.id })
    revalidatePath('/admin/')
    return {
      ok: true,
      message:
        `Draft revision built from ${outcome.document.claimIds.length} approved claim(s) ` +
        `(claim set ${outcome.claimSetSha256.slice(0, 12)}…). Nothing is live yet — review it below.`,
    }
  } catch (error) {
    return toMessage(error, 'Could not build the draft revision.')
  }
}

/**
 * Approves a draft and makes it the version the public sees.
 *
 * The confirmation is checked here, before `publishProfileRevision` is entered,
 * because that function is where the active pointer moves. Everything this
 * action can refuse — an unauthorised caller, an unparseable id, a revision
 * whose platform cannot be read, a confirmation that does not match — is
 * therefore refused without the site having changed at all.
 *
 * The expected confirmation is read from the revision rather than from the
 * form. A posted expectation would be a question travelling with its own
 * answer, which is not a confirmation of anything.
 */
export async function publishProfileRevisionAction(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  try {
    const operator = await requirePublisher()
    const revisionId = Uuid.parse(form.get('revisionId'))
    const confirmation = z.string().max(200).parse(form.get('confirmation') ?? '')
    const note = z.string().trim().max(2000).optional().parse(form.get('note') ?? undefined)

    const target = await publishConfirmationTarget(revisionId)
    if (!target) {
      return { ok: false, message: 'That revision does not exist.' }
    }

    if (!matchesPublishConfirmation(confirmation, target.platformSlug)) {
      return {
        ok: false,
        message: `Not published — the confirmation did not match. ${publishConfirmationHint(target.platformSlug)}`,
      }
    }

    await publishProfileRevision({ revisionId, approverId: operator.id, note })
    revalidatePublicSurfaces(target.platformSlug)
    return {
      ok: true,
      message: `Published. /agents/${target.platformSlug}/ now serves this revision.`,
    }
  } catch (error) {
    return toMessage(error, 'Could not publish the revision.')
  }
}

/**
 * Returns a platform's public profile to the revision it replaced.
 *
 * A reason is required rather than optional: the corrections record has to be
 * able to say why the site stopped saying something, and a reversal with no
 * stated cause is indistinguishable from an accident.
 */
export async function rollbackProfileAction(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  try {
    const operator = await requirePublisher()
    const platformId = Uuid.parse(form.get('platformId'))
    const reason = Reason.parse(form.get('reason'))

    const outcome = await rollbackProfile({ platformId, actorId: operator.id, reason })

    // The pointer has moved. From here, nothing may turn a success into a
    // failure — the slug read is only for addressing the cache.
    let slug: string | null = null
    try {
      slug = await platformSlugById(platformId)
    } catch (error) {
      console.error('[admin action] could not read the slug for revalidation', error)
    }
    revalidatePublicSurfaces(slug)

    return {
      ok: true,
      message:
        `Rolled back to revision ${outcome.restoredRevisionId.slice(0, 8)}…. ` +
        'The withdrawn revision remains in the record.',
    }
  } catch (error) {
    return toMessage(error, 'Could not roll the profile back.')
  }
}
