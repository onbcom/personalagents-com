'use server'

/**
 * Server actions for the VoiceGenie knowledge release admin surface.
 *
 * The same three rules as ../actions.ts hold: authorisation is checked here,
 * not inherited from the page that renders the form; FormData is parsed as
 * untrusted input; errors are returned as something an operator can act on.
 *
 * Generation may be done by any operator — it only builds a draft and touches
 * no public or spoken surface. Approval requires the publisher role, the same
 * as `publishProfileRevisionAction`: approving a release is what makes Persia
 * able to speak it, which is a publication-class decision.
 *
 * Neither action calls VoiceGenie, uploads anything, or makes any network
 * request. Both operate entirely through ../../../lib/voice/knowledge.ts,
 * which is itself database-only.
 */
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { requireOperator, requirePublisher } from '@/lib/session'
import { approveVoiceKnowledgeRelease, generateVoiceKnowledgeRelease } from '@/lib/voice/knowledge'

export type ActionState = { ok: boolean; message: string }

const Uuid = z.string().uuid()
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/, 'not a sha256 digest')

/** Turns a thrown VoiceKnowledgeError (or anything else) into an operator-readable message. */
function toMessage(error: unknown, fallback: string): ActionState {
  console.error('[admin voice action]', error)
  if (error instanceof Error && 'code' in error) {
    const detail = (error as { detail?: unknown }).detail
    const suffix = detail !== undefined ? `\n${JSON.stringify(detail)}` : ''
    return { ok: false, message: `${error.message}${suffix}` }
  }
  return { ok: false, message: fallback }
}

/**
 * Builds a new draft release from every currently publishable claim and the
 * active rubric. Never approves, never exports, never uploads.
 */
export async function generateVoiceKnowledgeReleaseAction(
  _previous: ActionState,
  _form: FormData,
): Promise<ActionState> {
  try {
    const operator = await requireOperator()
    const outcome = await generateVoiceKnowledgeRelease({ actorId: operator.id })
    revalidatePath('/admin/voice/')

    if (outcome.reused) {
      return {
        ok: true,
        message:
          `Nothing changed: release v${outcome.version} already has this exact content ` +
          `(sha256 ${outcome.contentSha256.slice(0, 12)}…). No new draft was created.`,
      }
    }
    return {
      ok: true,
      message:
        `Draft release v${outcome.version} built from ${outcome.release.facts.length} fact(s) ` +
        `(sha256 ${outcome.contentSha256.slice(0, 12)}…). Nothing is approved and nothing has ` +
        'been sent anywhere — review it below.',
    }
  } catch (error) {
    return toMessage(error, 'Could not build a draft release.')
  }
}

/**
 * Approves a draft release, making it the one an operator may export.
 *
 * `expectedContentSha256` is read from the page as a hidden field rendered
 * from the exact draft the operator reviewed; see
 * ../../../lib/voice/knowledge.ts for what happens when it, or the live
 * evidence behind it, has moved since.
 */
export async function approveVoiceKnowledgeReleaseAction(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  try {
    const operator = await requirePublisher()
    const releaseId = Uuid.parse(form.get('releaseId'))
    const expectedContentSha256 = Sha256.parse(form.get('expectedContentSha256'))
    const note = z.string().trim().max(2000).optional().parse(form.get('note') ?? undefined)

    const outcome = await approveVoiceKnowledgeRelease({
      releaseId,
      approverId: operator.id,
      expectedContentSha256,
      note,
    })
    revalidatePath('/admin/voice/')
    revalidatePath(`/admin/voice/${releaseId}/`)

    return {
      ok: true,
      message:
        `Approved release v${outcome.version}. It is ready to export and manually load into ` +
        'VoiceGenie — nothing was uploaded automatically.',
    }
  } catch (error) {
    return toMessage(error, 'Could not approve the release.')
  }
}
