'use client'

/**
 * A form bound to a server action, with its result shown inline.
 *
 * Every admin mutation goes through one of these rather than through fetch(),
 * so the request carries Next's action protection and works without JavaScript.
 */
import { useActionState } from 'react'
import type { ReactNode } from 'react'
import type { ActionState, MessageTone } from '../actions'

const INITIAL: ActionState = { ok: false, message: '' }

const TONE_CLASS: Record<MessageTone, string> = {
  success: 'text-kinetic-700',
  // Amber, not red: nothing broke. The request was handled and the operator's
  // submission did not land, which is a different thing from a failure and must
  // not be dressed as one.
  warning: 'text-amber-700',
  error: 'text-red-700',
}

function toneOf(state: ActionState): MessageTone {
  return state.tone ?? (state.ok ? 'success' : 'error')
}

export function ActionForm({
  action,
  submitLabel,
  children,
  destructive = false,
}: {
  action: (previous: ActionState, form: FormData) => Promise<ActionState>
  submitLabel: string
  children?: ReactNode
  destructive?: boolean
}) {
  const [state, formAction, pending] = useActionState(action, INITIAL)

  return (
    <form action={formAction} className="space-y-3">
      {children}
      <button
        type="submit"
        disabled={pending}
        className={`rounded-full px-4 py-2 text-sm font-medium disabled:opacity-50 ${
          destructive
            ? 'border border-space-300 text-space-700 hover:bg-space-100'
            : 'bg-space-900 text-white hover:bg-space-700'
        }`}
      >
        {pending ? 'Working…' : submitLabel}
      </button>

      {state.message ? (
        <p
          role="status"
          className={`whitespace-pre-wrap text-sm ${TONE_CLASS[toneOf(state)]}`}
        >
          {state.message}
        </p>
      ) : null}
    </form>
  )
}
