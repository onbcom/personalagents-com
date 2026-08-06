'use server'

/**
 * Re-announcing an implementation-assistance request that was never delivered.
 *
 * This is an operator-triggered retry of the owner alert, and nothing else. It
 * cannot edit a request, cannot contact the visitor, and cannot change what the
 * visitor was told — the only thing it can do is try again to tell a human that
 * somebody is waiting.
 *
 * `requireOperator()` runs before a single field of the form is read. A server
 * action is a POST endpoint and the page that renders its button is not what
 * protects it, so an unauthorised request is turned away before it can even name
 * a record — and this record holds a visitor's email address and their consent.
 * The ordering is asserted in tests/unit/admin-request-actions.test.ts rather
 * than left to review.
 *
 * The retry is bounded by `MAX_OWNER_ALERT_ATTEMPTS` inside the service, not
 * here: the bound belongs to the request, so clicking this button in a different
 * tab, or in a different session, cannot buy more attempts than the row allows.
 * Concurrency is handled the same way — the claiming UPDATE is what decides who
 * sends, so two operators clicking at once produce one email and one honest
 * "already in flight".
 */
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { requireOperator } from '@/lib/session'
import {
  MAX_OWNER_ALERT_ATTEMPTS,
  notifyOwnerOfAssistanceRequest,
  type OwnerAlertOutcome,
} from '@/lib/consultations/requests'
import type { ActionState } from '../actions'

/**
 * FormData is untrusted input in exactly the way a JSON body is, and this
 * codebase's rule (src/app/admin/actions.ts) is that an action parses its own
 * input with Zod rather than leaning on the service it calls. The service does
 * validate; a caller that relies on the callee to do it has no rule left the
 * moment a second caller appears.
 */
const Uuid = z.string().uuid()

/**
 * Every outcome stated as what it actually was.
 *
 * `already_sent` and `in_flight` are `ok: true`/`ok: false` respectively but
 * neither is a success this click produced, so both read as warnings — showing
 * "Sent" for a message this attempt did not send is the same class of untrue
 * statement the whole alerting path exists to prevent.
 *
 * None of these messages carry a provider hostname, a database error, or a
 * credential. The operator is told which outcome occurred; the detail is on the
 * request row (`owner_alert_error`) and in the server log.
 */
function describe(outcome: OwnerAlertOutcome): ActionState {
  switch (outcome.code) {
    case 'sent':
      return { ok: true, message: 'The owner has been alerted about this request.', tone: 'success' }
    case 'already_sent':
      return {
        ok: true,
        message:
          'This request had already been announced, so nothing was sent again. The owner has it.',
        tone: 'warning',
      }
    case 'in_flight':
      return {
        ok: false,
        message:
          'Another attempt is in flight right now, so this one stood down rather than sending a ' +
          'second copy. Reload in a moment to see how it ended.',
        tone: 'warning',
      }
    case 'attempts_exhausted':
      return {
        ok: false,
        message:
          `This request has used all ${MAX_OWNER_ALERT_ATTEMPTS} of its alert attempts and will ` +
          'not be retried automatically. Contact the visitor directly using the address below.',
        tone: 'error',
      }
    case 'not_configured':
      return {
        ok: false,
        message:
          'There is nowhere to send: no owner alert address is configured, or the email provider ' +
          'has no credentials. Nothing was sent, and the request is still waiting.',
        tone: 'error',
      }
    case 'provider_failed':
      return {
        ok: false,
        message:
          'The email provider did not accept the alert, so nobody was notified by this attempt. ' +
          'The reason is recorded against the request below.',
        tone: 'error',
      }
    case 'unknown_request':
      return { ok: false, message: 'No such assistance request.', tone: 'error' }
    case 'error':
    default:
      return {
        ok: false,
        message: 'The alert could not be attempted. The failure is in the server log.',
        tone: 'error',
      }
  }
}

export async function retryOwnerAlertAction(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  try {
    await requireOperator()
  } catch {
    return { ok: false, message: 'Not authorised.', tone: 'error' }
  }

  const submitted = form.get('requestId')
  const parsed = Uuid.safeParse(typeof submitted === 'string' ? submitted.trim() : submitted)
  if (!parsed.success) {
    return { ok: false, message: 'No request was named, so nothing was sent.', tone: 'error' }
  }
  const requestId = parsed.data

  const outcome = await notifyOwnerOfAssistanceRequest(requestId)

  revalidatePath('/admin/requests/')
  revalidatePath(`/admin/requests/${requestId}/`)

  return describe(outcome)
}
