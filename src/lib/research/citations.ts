/**
 * Citation extraction and report normalization.
 *
 * SPEC.md §8.3: a report whose prose survives import but whose citations are
 * lost cannot advance. This module is where that is decided. It reads the
 * submitted bytes and produces two things — the URLs the report cited, and a
 * plain-text form of the report — without fetching anything. Fetching and
 * snapshotting those URLs is `src/lib/evidence/capture.ts`, which already
 * applies its own SSRF checks; a URL leaving this module is a string, not a
 * request.
 *
 * Only http(s) URLs are treated as citations. A `javascript:` or `file:` URL is
 * dropped rather than stored, because it names something a reader cannot check
 * and, in the first case, is the payload of an attack rather than a source.
 */
import * as cheerio from 'cheerio'

/** How many citations one report may carry before we stop counting. */
const MAX_CITATIONS = 500

/** Trailing characters that are punctuation in prose, not part of the URL. */
const TRAILING_PUNCTUATION = /[.,;:!?)\]}>'"]+$/

function isHttpUrl(candidate: string): boolean {
  try {
    const { protocol } = new URL(candidate)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Normalizes a URL for deduplication without changing what it addresses.
 *
 * The fragment is dropped: `#pricing` names a position on a page, not a
 * different page, and snapshotting the same page twice because two citations
 * pointed at different headings would be waste. Query strings are kept — they
 * routinely select the plan or region a price applies to.
 */
function canonicalizeUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(TRAILING_PUNCTUATION, '')
  if (!isHttpUrl(trimmed)) return null
  try {
    const url = new URL(trimmed)
    url.hash = ''
    return url.toString()
  } catch {
    return null
  }
}

/**
 * True if `html` contains content a browser would execute.
 *
 * Deliberately conservative and deliberately not a sanitizer: the report is
 * stored and later read by an operator, and the safe response to a script tag
 * in a research report is to refuse the report and ask for the Markdown export,
 * not to quietly strip it and keep going. A stripped report is a report whose
 * stored bytes are no longer what the operator submitted.
 */
export function containsActiveContent(text: string): boolean {
  return (
    /<\s*script\b/i.test(text) ||
    /<\s*iframe\b/i.test(text) ||
    /<\s*object\b/i.test(text) ||
    /<\s*embed\b/i.test(text) ||
    /\bjavascript\s*:/i.test(text) ||
    /\bdata\s*:\s*text\/html/i.test(text) ||
    // An inline event handler, e.g. onclick= / onerror= .
    /\son[a-z]+\s*=\s*["'a-z0-9]/i.test(text)
  )
}

/**
 * Extracts the citation inventory from a report.
 *
 * HTML is parsed properly (hrefs only); Markdown and plain text are scanned for
 * link targets, autolinks, and bare URLs. Returns canonical, deduplicated
 * http(s) URLs in the order they first appear, so the inventory reads in the
 * same order as the report.
 */
export function extractCitationUrls(text: string, contentType: string): string[] {
  const found: string[] = []
  const seen = new Set<string>()

  const add = (candidate: string): void => {
    if (found.length >= MAX_CITATIONS) return
    const canonical = canonicalizeUrl(candidate)
    if (!canonical || seen.has(canonical)) return
    seen.add(canonical)
    found.push(canonical)
  }

  if (contentType === 'text/html') {
    const $ = cheerio.load(text)
    $('a[href]').each((_, element) => {
      const href = $(element).attr('href')
      if (href) add(href)
    })
    return found
  }

  // Markdown link targets: [label](url "title")
  for (const match of text.matchAll(/\]\(\s*(<[^>]+>|[^\s)]+)/g)) {
    const raw = match[1] ?? ''
    add(raw.startsWith('<') ? raw.slice(1, -1) : raw)
  }
  // Autolinks: <https://example.com/x>
  for (const match of text.matchAll(/<((?:https?):\/\/[^\s>]+)>/gi)) {
    add(match[1] ?? '')
  }
  // Bare URLs anywhere else in the prose.
  for (const match of text.matchAll(/\bhttps?:\/\/[^\s<>"'`)\]]+/gi)) {
    add(match[0])
  }

  return found
}

/**
 * Produces the plain-text form stored alongside the immutable original.
 *
 * For Markdown and text the report already is text, so the original is returned
 * unchanged — normalizing it would mean the stored "normalized" object differs
 * from the report for no reader's benefit. For HTML, tags are removed and link
 * targets are appended in brackets so a citation is still visible to whoever
 * reads the normalized text, rather than vanishing with the markup.
 */
export function normalizeReportText(text: string, contentType: string): string {
  if (contentType !== 'text/html') return text

  const $ = cheerio.load(text)
  $('script, style, noscript, template').remove()
  $('a[href]').each((_, element) => {
    const node = $(element)
    const href = node.attr('href')
    const canonical = href ? canonicalizeUrl(href) : null
    if (canonical) node.replaceWith(`${node.text()} <${canonical}>`)
  })
  $('br').replaceWith('\n')
  $('p, div, li, h1, h2, h3, h4, h5, h6, tr').each((_, element) => {
    $(element).append('\n')
  })

  return $.root()
    .text()
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
