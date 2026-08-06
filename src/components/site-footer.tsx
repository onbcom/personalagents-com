import Link from 'next/link'

const COLUMNS = [
  {
    heading: 'Research',
    links: [
      { href: '/directory/', label: 'Platform directory' },
      { href: '/articles/', label: 'Articles' },
      { href: '/what-is-an-agent/', label: 'What is an agent?' },
      { href: '/methodology/', label: 'How we verify' },
    ],
  },
  {
    heading: 'Choose',
    links: [
      { href: '/quiz/', label: 'Agent finder' },
      { href: '/use-cases/', label: 'Use cases by role' },
      { href: '/setup/', label: 'Setup service' },
      { href: '/aileen/', label: 'Aileen (coming soon)' },
    ],
  },
  {
    heading: 'Trust',
    links: [
      { href: '/methodology/', label: 'Methodology' },
      { href: '/disclosure/', label: 'Disclosure' },
      { href: '/corrections/', label: 'Corrections' },
    ],
  },
  {
    heading: 'Legal',
    links: [
      { href: '/privacy/', label: 'Privacy' },
      { href: '/terms/', label: 'Terms' },
    ],
  },
] as const

export function SiteFooter() {
  return (
    <footer className="mt-24 border-t border-space-200 bg-white">
      <div className="mx-auto max-w-6xl px-5 py-14">
        <div className="grid gap-10 sm:grid-cols-2 lg:grid-cols-4">
          {COLUMNS.map((column) => (
            <div key={column.heading}>
              <h2 className="font-mono text-xs font-semibold uppercase tracking-widest text-space-500">
                {column.heading}
              </h2>
              <ul className="mt-4 space-y-2.5 text-sm">
                {column.links.map((link) => (
                  <li key={link.href}>
                    <Link
                      href={link.href}
                      className="text-space-700 transition-colors hover:text-space-950"
                    >
                      {link.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        <div className="mt-12 border-t border-space-200 pt-8 text-sm text-space-500">
          <p className="max-w-2xl">
            Every platform fact published here traces to a recorded claim and a
            captured source. Where we have not verified something, we say so
            rather than estimating it.
          </p>
          <p className="mt-4">
            &copy; {new Date().getFullYear()} PersonalAgents.com
          </p>
        </div>
      </div>
    </footer>
  )
}
