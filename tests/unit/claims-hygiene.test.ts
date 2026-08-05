/**
 * Claims hygiene.
 *
 * MIGRATION-CONTRACT.md §3 lists the categories of unsupported statement the
 * previous site published and that must not reappear. Prose rules decay; this
 * makes the important ones fail the build instead.
 *
 * A pattern here is a smell detector, not a proof of dishonesty — a legitimate
 * use can be allowlisted below with a reason. What it prevents is the specific
 * failure mode of reintroducing confident, unsourced credibility copy.
 */
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')

/** Only public-facing content is scanned. */
const SCAN_ROOTS = ['src/app', 'src/components', 'src/content', 'src/data']

/**
 * Files whose subject matter is the prohibition itself. These pages describe what
 * the site no longer claims, which necessarily requires naming it.
 */
const ALLOWLIST = new Set([
  'src/app/methodology/page.tsx',
  'src/app/page.tsx',
  'src/app/corrections/page.tsx',
  'src/app/directory/page.tsx',
  'src/data/personas.ts',
  'src/content/articles/best-ai-agent-platforms-2026.md',
])

const BANNED: { rule: string; re: RegExp }[] = [
  {
    rule: 'independent-testing-claim',
    re: /\b(?:after testing|we tested|our testing|we(?:'ve| have) tested|independently (?:assessed|tested|verified|evaluated)|hands-on (?:testing|evaluation))\b/i,
  },
  {
    rule: 'self-declared-authority',
    re: /\bthe (?:leading|definitive|foremost) (?:authority|source)\b|\bauthority on autonomous\b/i,
  },
  {
    rule: 'unverifiable-neutrality-claim',
    re: /\b(?:an? )?unbiased (?:review|assessment|ranking|comparison)\b/i,
  },
  {
    rule: 'numeric-platform-rating',
    re: /\b(?:score|rating|rated)[:\s]+\d+(?:\.\d+)?\s*(?:\/|out of)\s*(?:10|5|100)\b/i,
  },
  {
    rule: 'ranked-superlative',
    re: /\bbest (?:overall|for|value|choice)\b\s*[:—-]/i,
  },
  {
    rule: 'invented-outcome-statistic',
    re: /\b(?:reduce|cut|save|increase|boost|improve)[a-z]*\s+(?:[a-z\s]{0,24}?)\bby \d{1,3}\s*%/i,
  },
  {
    rule: 'fabricated-case-study',
    re: /\bFortune \d{3}\b|\ba (?:senior )?(?:VP|CTO|CEO) at a\b/i,
  },
]

function scanFiles(): string[] {
  const found: string[] = []

  function walk(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.(tsx?|md|json)$/.test(entry.name)) found.push(full)
    }
  }

  for (const root of SCAN_ROOTS) walk(path.join(REPO_ROOT, root))
  return found
}

describe('no unsupported public statement', () => {
  const findings: { file: string; line: number; rule: string; text: string }[] =
    []

  for (const file of scanFiles()) {
    const rel = path.relative(REPO_ROOT, file)
    if (ALLOWLIST.has(rel)) continue

    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, index) => {
        for (const { rule, re } of BANNED) {
          if (re.test(line)) {
            findings.push({
              file: rel,
              line: index + 1,
              rule,
              text: line.trim().slice(0, 160),
            })
          }
        }
      })
  }

  it('publishes no banned credibility claim', () => {
    expect(findings).toEqual([])
  })

  it('carries no fabricated persona data across the migration', () => {
    const dataFiles = readdirSync(path.join(REPO_ROOT, 'src/data'))
    // The original personas.json held invented statistics and a fabricated
    // Fortune 500 case study. It is preserved in git history, not in the build.
    expect(dataFiles).not.toContain('personas.json')
  })
})
