'use client'

/**
 * A form bound to a server action, with its result shown inline.
 *
 * Every admin mutation goes through one of these rather than through fetch(),
 * so the request carries Next's action protection and works without JavaScript.
 */
import { useActionState } from 'react'
import type { ReactNode } from 'react'
import type { ActionState } from '../actions'

const INITIAL: ActionState = { ok: false, message: '' }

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
          className={`whitespace-pre-wrap text-sm ${
            state.ok ? 'text-kinetic-700' : 'text-red-700'
          }`}
        >
          {state.message}
        </p>
      ) : null}
    </form>
  )
}
