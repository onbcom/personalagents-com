/**
 * The security headers Netlify's edge is told to send, checked against the ones
 * the application sends.
 *
 * These two have to agree, and until now nothing made them. The Next runtime
 * emits the headers in `securityHeaders()`; netlify.toml re-declares the fixed
 * ones so they also reach static assets, which bypass the server layer. A value
 * that changes in one place and not the other produces a site that is quietly
 * less protected than its source says it is, and the only thing that caught it
 * was a deployed preview — deploy 6a741f59cb2dd45011baefd7, where the edge
 * answered `Strict-Transport-Security: max-age=31536000; includeSubDomains;
 * preload`, Netlify's own one-year default for `*.netlify.app`, in place of the
 * two years this application states. A gate that needs a deploy to fire is not
 * a gate; this one runs in the unit suite.
 *
 * netlify.toml is read as text and parsed here rather than through a TOML
 * library, because adding a dependency to assert four literals is a worse trade
 * than thirty lines that only understand the three constructs this file uses.
 * The parser is deliberately narrow: if it stops understanding netlify.toml it
 * returns nothing, and the first test below fails loudly rather than letting the
 * rest pass on an empty result.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { securityHeaders } from '../../next.config'

const NETLIFY_TOML_PATH = fileURLToPath(new URL('../../netlify.toml', import.meta.url))
const NETLIFY_TOML = readFileSync(NETLIFY_TOML_PATH, 'utf8')

/** One `[[headers]]` rule: the paths it covers, and the headers it sets. */
type EdgeHeaderRule = { for: string; values: Record<string, string> }

const TABLE = /^\[\[?([^\]]+)\]\]?$/
const ASSIGNMENT = /^([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"$/

/**
 * Every top-level `[[headers]]` rule in the file.
 *
 * Anything that is not a `[[headers]]` table or its `[headers.values]` child is
 * skipped, so `[build]`, `[context.deploy-preview.environment]` and comments
 * cannot contribute a value.
 */
function parseHeaderRules(toml: string): EdgeHeaderRule[] {
  const rules: EdgeHeaderRule[] = []
  let current: EdgeHeaderRule | null = null
  let inValues = false

  for (const raw of toml.split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue

    const table = TABLE.exec(line)
    if (table) {
      const name = table[1]?.trim()
      if (name === 'headers') {
        current = { for: '', values: {} }
        rules.push(current)
        inValues = false
      } else if (name === 'headers.values' && current) {
        inValues = true
      } else {
        current = null
        inValues = false
      }
      continue
    }

    const assignment = ASSIGNMENT.exec(line)
    if (!assignment || !current) continue
    const [, key, value] = assignment
    if (key === undefined || value === undefined) continue
    if (inValues) current.values[key] = value
    else if (key === 'for') current.for = value
  }

  return rules
}

const RULES = parseHeaderRules(NETLIFY_TOML)

function ruleFor(path: string): EdgeHeaderRule {
  const matches = RULES.filter((rule) => rule.for === path)
  expect(matches).toHaveLength(1)
  const rule = matches[0]
  // Unreachable past the assertion above; stated so the helper returns a rule
  // rather than a maybe-rule, and so a parser that stops matching says why.
  if (!rule) throw new Error(`netlify.toml declares no [[headers]] rule for ${path}`)
  return rule
}

/**
 * The headers netlify.toml is responsible for restating: everything
 * `securityHeaders()` sends except the policy, which is derived at build time
 * and must not be hand-copied into a second file.
 */
const RESTATED = securityHeaders({}).filter((header) => header.key !== 'Content-Security-Policy')

describe('netlify.toml edge headers', () => {
  it('parses the file it is asserting against', () => {
    // Guards every other test here: a parser that silently understood nothing
    // would make all of them vacuously true.
    expect(RULES.map((rule) => rule.for)).toEqual(['/*', '/admin/*'])
  })

  it('restates every application security header at the edge, byte for byte', () => {
    const global = ruleFor('/*')
    for (const { key, value } of RESTATED) {
      expect({ key, value: global.values[key] }).toEqual({ key, value })
    }
  })

  it('states the application HSTS value, not the shorter platform default', () => {
    // A literal, not a re-derivation: the incident was the edge substituting a
    // different max-age, so the number is written out where review can see it.
    const hsts = ruleFor('/*').values['Strict-Transport-Security']
    expect(hsts).toBe('max-age=63072000; includeSubDomains; preload')
    expect(hsts).not.toContain('max-age=31536000')
  })

  it('adds nothing at the edge that the application does not also send', () => {
    // Set equality, not containment. An edge-only header is a header no test of
    // the application can see and no reader of next.config.ts would expect.
    const declared = Object.keys(ruleFor('/*').values).sort()
    expect(declared).toEqual(RESTATED.map((header) => header.key).sort())
  })

  it('does not hand-copy the Content-Security-Policy into the edge config', () => {
    // The policy is assembled from the environment at build time. A second,
    // literal copy here would drift from it and win on static assets.
    const names = Object.keys(ruleFor('/*').values).map((key) => key.toLowerCase())
    expect(names).not.toContain('content-security-policy')
    expect(names).not.toContain('content-security-policy-report-only')
  })

  it('never applies X-Robots-Tag site-wide', () => {
    // The global rule reaches production. `noindex` there would de-index the
    // business. Previews are kept out of the index by Netlify's own
    // `X-Robots-Tag: noindex` on deploy previews and superseded branch deploys,
    // not by anything in this file.
    expect(Object.keys(ruleFor('/*').values)).not.toContain('X-Robots-Tag')
  })

  it('keeps the admin surface unindexed in every context', () => {
    expect(ruleFor('/admin/*').values['X-Robots-Tag']).toBe('noindex, nofollow, noarchive')
  })

  it('declares no deploy-context-scoped headers, which Netlify does not honour', () => {
    // Netlify's file-based configuration reference: headers "are GLOBAL for all
    // builds - they do not get scoped to contexts no matter where you define
    // them in the file." A `[[context.deploy-preview.headers]]` block is
    // therefore either inert or global, and the global reading would publish
    // preview-only directives on production.
    const scoped = NETLIFY_TOML.split('\n')
      .map((line) => line.trim())
      .filter((line) => /^\[\[?context\.[A-Za-z0-9_-]+\.headers/.test(line))
    expect(scoped).toEqual([])
  })
})
