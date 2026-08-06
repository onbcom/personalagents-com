import Link from 'next/link'

const NAV = [
  { href: '/directory/', label: 'Directory' },
  { href: '/quiz/', label: 'Finder' },
  { href: '/use-cases/', label: 'Use cases' },
  { href: '/articles/', label: 'Articles' },
  { href: '/what-is-an-agent/', label: 'What is an agent?' },
  // Aileen is not live — the badge next to the label is deliberate so the
  // nav itself never overstates availability (INTPREV-04).
  { href: '/aileen/', label: 'Aileen', badge: 'Coming soon' },
] as const

export function SiteHeader() {
  return (
    <header className="sticky top-0 z-50 border-b border-space-200/80 bg-space-50/85 backdrop-blur-md">
      <div className="mx-auto flex h-16 max-w-6xl items-center gap-6 px-5">
        <Link
          href="/"
          className="font-display text-lg font-bold tracking-tight text-space-950"
        >
          Personal<span className="text-kinetic-700">Agents</span>
        </Link>

        <nav aria-label="Primary" className="hidden md:block">
          <ul className="flex items-center gap-6 text-sm">
            {NAV.map((item) => (
              <li key={item.href}>
                <Link
                  href={item.href}
                  className="inline-flex items-center gap-1.5 text-space-700 transition-colors hover:text-space-950"
                >
                  {item.label}
                  {'badge' in item ? (
                    <span className="rounded-full bg-space-100 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-space-500">
                      {item.badge}
                    </span>
                  ) : null}
                </Link>
              </li>
            ))}
          </ul>
        </nav>

        <Link
          href="/quiz/"
          className="ml-auto rounded-full border border-space-950/10 bg-space-950 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-space-800"
        >
          Find your agent
        </Link>
      </div>

      {/* Mobile navigation: a plain, always-visible scroll row. No JS, no
          hamburger state to get wrong, and every destination stays reachable. */}
      <nav aria-label="Primary mobile" className="border-t border-space-200/70 md:hidden">
        <ul className="mx-auto flex max-w-6xl gap-5 overflow-x-auto px-5 py-2 text-sm">
          {NAV.map((item) => (
            <li key={item.href} className="shrink-0">
              <Link href={item.href} className="inline-flex items-center gap-1.5 text-space-700">
                {item.label}
                {'badge' in item ? (
                  <span className="rounded-full bg-space-100 px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wide text-space-500">
                    {item.badge}
                  </span>
                ) : null}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
    </header>
  )
}
