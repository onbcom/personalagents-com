import type { ReactNode } from 'react'

/**
 * Standard page masthead. Kept deliberately type-led rather than decorative so
 * interior pages do not each invent their own hero treatment.
 */
export function PageHeader({
  eyebrow,
  title,
  standfirst,
  children,
}: {
  eyebrow?: string
  title: string
  standfirst?: string
  children?: ReactNode
}) {
  return (
    <header className="border-b border-space-200 bg-space-950">
      <div className="mx-auto max-w-6xl px-5 py-16 lg:py-20">
        {eyebrow ? (
          <p className="font-mono text-xs uppercase tracking-[0.2em] text-kinetic-400">
            {eyebrow}
          </p>
        ) : null}
        <h1 className="mt-4 max-w-3xl text-4xl text-white sm:text-5xl">
          {title}
        </h1>
        {standfirst ? (
          <p className="mt-5 max-w-2xl text-lg text-space-300">{standfirst}</p>
        ) : null}
        {children}
      </div>
    </header>
  )
}

/**
 * The site's standing disclosure for surfaces that do not yet carry verified
 * claims. Being explicit about an empty record is the honest alternative to
 * filling it with plausible copy.
 */
export function EvidenceNotice({ children }: { children: ReactNode }) {
  return (
    <aside className="rounded-card border border-space-200 bg-white p-7">
      <h2 className="font-mono text-xs uppercase tracking-[0.16em] text-space-500">
        Where the evidence stands
      </h2>
      <div className="mt-4 space-y-4 text-space-700">{children}</div>
    </aside>
  )
}
