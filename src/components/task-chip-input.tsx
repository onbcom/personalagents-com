'use client'

import { useRef } from 'react'

/**
 * Example tasks shown as chips beneath the homepage task input. `label` is
 * the short chip text; `value` is the fuller phrasing written into the input
 * (and handed to /quiz/ as `_task`) when the chip is clicked, matching the
 * phrasing/flow of the UX reference this hero is built from (commit
 * 8e30688, read-only — see 05-03-PLAN.md).
 */
const TASK_EXAMPLES = [
  { label: 'Stay on top of leads', value: 'Stay on top of new leads' },
  { label: 'Tame my inbox', value: 'Sort my inbox and prepare replies' },
  { label: 'Plan my week', value: 'Organize my priorities and plan my week' },
  { label: 'Not sure yet', value: 'Show me what a personal agent could handle' },
] as const

/**
 * Client island for the homepage task-first hero. Kept separate from
 * src/app/page.tsx (a server component) so the page keeps its `metadata`
 * export — a `'use client'` file cannot export `metadata`.
 *
 * The surrounding `<form action="/quiz/" method="get">` in page.tsx still
 * works with JavaScript disabled: this renders a plain, required text input
 * named `_task` (the reserved-prefix query key /quiz/ round-trips as its own
 * state rather than scoring as a rubric answer — see RESERVED_QUERY_PREFIX
 * in src/app/quiz/page.tsx). The chip buttons below are a pure client-side
 * convenience layered on top of that already-functional form; a visitor
 * with JS disabled just types into the input directly.
 */
export function TaskChipInput() {
  const inputRef = useRef<HTMLInputElement>(null)

  return (
    <div>
      <label htmlFor="task" className="sr-only">
        What would make your week easier?
      </label>
      <input
        ref={inputRef}
        id="task"
        name="_task"
        type="text"
        autoComplete="off"
        required
        maxLength={500}
        placeholder="e.g. Follow up with new leads every weekday"
        className="w-full rounded-full border border-white/20 bg-white/10 px-6 py-4 text-white placeholder:text-space-400 focus:border-kinetic-400 focus:outline-none"
      />
      <div
        role="group"
        aria-label="Task examples"
        className="mt-4 flex flex-wrap gap-2"
      >
        {TASK_EXAMPLES.map((example) => (
          <button
            key={example.label}
            type="button"
            onClick={() => {
              if (inputRef.current) {
                inputRef.current.value = example.value
                inputRef.current.focus()
              }
            }}
            className="rounded-full border border-white/20 px-4 py-2 text-sm text-space-200 transition-colors hover:border-kinetic-400 hover:text-white"
          >
            {example.label}
          </button>
        ))}
      </div>
    </div>
  )
}
