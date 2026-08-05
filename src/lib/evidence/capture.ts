/**
 * Evidence capture.
 *
 * A link is not evidence — the captured snapshot is. `captureSource()` fetches
 * an operator-supplied public URL, stores the exact bytes received in R2, and
 * writes an immutable `sources` row pointing at them. `captureManualNote()`
 * does the same for a fact learned outside the web (a phone call, an email
 * reply) by storing the operator's note text as the artefact instead.
 *
 * `sources` carries no UPDATE grant for the application role (see
 * migrations/0005_roles.sql) — INSERT and SELECT only — so every row here must
 * be correct on the first write.
 *
 * The other reason this file is careful: it fetches a URL supplied by an
 * operator from inside the deployment, which is exactly the shape of request
 * SSRF attacks target (steal cloud metadata credentials, reach internal
 * services, pivot through an open redirect). Every network step below exists
 * to close one specific version of that attack; the comments say which.
 */
import { createHash } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { transaction } from '../db'
import { maxFetchBytes, sourceFetchUserAgent } from '../env'
import { getStorage } from '../storage'

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type CaptureErrorCode =
  | 'invalid_url'
  | 'blocked_address'
  | 'too_many_redirects'
  | 'fetch_failed'
  | 'http_error'
  | 'too_large'
  | 'unsupported_content_type'
  | 'timeout'
  | 'invalid_input'

export class CaptureError extends Error {
  readonly code: CaptureErrorCode
  override readonly cause?: unknown

  constructor(code: CaptureErrorCode, message: string, options?: { cause?: unknown }) {
    super(message)
    this.name = 'CaptureError'
    this.code = code
    this.cause = options?.cause
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Mirrors the `sources.source_type` CHECK constraint in migrations/0002_evidence.sql. */
export type SourceType =
  | 'vendor_doc'
  | 'vendor_pricing'
  | 'vendor_terms'
  | 'third_party'
  | 'regulatory'
  | 'manual_note'

/** `manual_note` is reserved for `captureManualNote()`; a web fetch cannot claim to be one. */
export type FetchableSourceType = Exclude<SourceType, 'manual_note'>

/** A `sources` row, shaped exactly as the driver returns it (snake_case columns, no ORM mapping). */
export interface SourceRow {
  id: string
  platform_id: string | null
  url: string
  title: string | null
  publisher: string | null
  source_type: SourceType
  storage_key: string
  content_sha256: string
  content_type: string
  byte_size: number
  captured_at: Date
  captured_by: string | null
  created_at: Date
}

export interface CaptureSourceInput {
  url: string
  sourceType: FetchableSourceType
  platformId?: string | null
  title?: string | null
  publisher?: string | null
  /** User attributed as the capturer in the audit log; null for an unattended capture. */
  capturedBy?: string | null
  actorType?: 'user' | 'system'
  /** Overrides for tests; production callers should leave these at their defaults. */
  maxRedirects?: number
  timeoutMs?: number
}

export interface CaptureManualNoteInput {
  /**
   * Short human-readable description of where the note came from, e.g.
   * "Phone call with Acme sales, 2026-08-05". Stored in the `url` column:
   * that column is plain TEXT with no URI-shape constraint, and a fact
   * learned on a call has no URL to put there.
   */
  reference: string
  noteText: string
  platformId?: string | null
  title?: string | null
  publisher?: string | null
  capturedBy?: string | null
  actorType?: 'user' | 'system'
}

// ---------------------------------------------------------------------------
// SSRF address checks
// ---------------------------------------------------------------------------

/**
 * True if `ip` (already a bare address, no brackets) must not be connected
 * to from inside the deployment: loopback, RFC1918 private, link-local
 * (including the 169.254.169.254 cloud metadata endpoint), IPv6 unique-local,
 * unspecified, or an IPv4-mapped equivalent of any of those. Exported so the
 * policy is independently unit-testable against a full address table rather
 * than only through an end-to-end fetch.
 */
export function isBlockedAddress(ip: string): boolean {
  const normalized = ip.trim().toLowerCase()

  if (isIP(normalized) === 4) {
    return isBlockedIPv4(normalized)
  }
  if (isIP(normalized) === 6) {
    return isBlockedIPv6(normalized)
  }
  // Something net.isIP does not recognise as an address cannot be proven
  // safe, so it is treated as blocked rather than let an unparsed literal
  // slip past the check that exists specifically to catch this class of bug.
  return true
}

function isBlockedIPv4(ip: string): boolean {
  const parts = ip.split('.').map((part) => Number.parseInt(part, 10))
  const a = parts[0] ?? 0
  const b = parts[1] ?? 0
  if (a === 127) return true // loopback (127.0.0.0/8)
  if (a === 10) return true // RFC1918 private
  if (a === 172 && b >= 16 && b <= 31) return true // RFC1918 private (172.16.0.0/12)
  if (a === 192 && b === 168) return true // RFC1918 private
  if (a === 169 && b === 254) return true // link-local; this is where the cloud metadata endpoint lives
  if (a === 0) return true // "this network" / unspecified
  return false
}

function isBlockedIPv6(ip: string): boolean {
  if (ip === '::1') return true // loopback
  if (ip === '::') return true // unspecified

  // An IPv4-mapped address (::ffff:a.b.c.d, or the equivalent two-hex-group
  // form) inherits the IPv4 policy rather than getting a free pass for being
  // spelled as IPv6 — this is a classic SSRF-filter bypass otherwise.
  const mapped = extractIPv4Mapped(ip)
  if (mapped) return isBlockedIPv4(mapped)

  const firstGroup = ip.split(':')[0]
  if (firstGroup) {
    const value = Number.parseInt(firstGroup, 16)
    if (Number.isFinite(value)) {
      if ((value & 0xffc0) === 0xfe80) return true // link-local, fe80::/10
      if ((value & 0xfe00) === 0xfc00) return true // unique-local, fc00::/7
    }
  }
  return false
}

function extractIPv4Mapped(ip: string): string | null {
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(ip)
  if (dotted?.[1]) return dotted[1]

  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip)
  if (hex?.[1] && hex[2]) {
    const hi = Number.parseInt(hex[1], 16)
    const lo = Number.parseInt(hex[2], 16)
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
  }
  return null
}

function stripBrackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

// ---------------------------------------------------------------------------
// URL validation
// ---------------------------------------------------------------------------

/**
 * Parses and validates a candidate URL (the original target or a redirect
 * hop). Deliberately does not touch the network — DNS resolution is a
 * separate step so redirect targets can be re-validated the same way as the
 * initial URL before either is fetched.
 */
function parseAndValidateUrl(rawUrl: string): URL {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch (error) {
    throw new CaptureError('invalid_url', `"${rawUrl}" is not a valid URL.`, { cause: error })
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    // file:, data:, and javascript: all name something other than a network
    // fetch of a page; rejecting everything but http(s) removes that whole
    // class of scheme-confusion trick in one check.
    throw new CaptureError(
      'invalid_url',
      `URL scheme "${url.protocol}" is not permitted; only http and https are allowed.`,
    )
  }

  const hostname = stripBrackets(url.hostname).toLowerCase()
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.local')
  ) {
    // These names resolve to loopback/LAN addresses on enough systems (and
    // are reserved for exactly that purpose) that they are blocked by name,
    // without waiting on a DNS answer to say so.
    throw new CaptureError(
      'blocked_address',
      `Host "${hostname}" is a reserved local name and cannot be captured.`,
    )
  }

  return url
}

/**
 * Resolves `url`'s host and rejects it if any resolved address is blocked.
 * Runs on the initial URL and again on every redirect target — a redirect to
 * 169.254.169.254 after a perfectly public first hop is the classic bypass
 * this exists to close.
 */
async function assertHostnameResolvesSafely(url: URL): Promise<void> {
  const hostname = stripBrackets(url.hostname)

  if (isIP(hostname) !== 0) {
    if (isBlockedAddress(hostname)) {
      throw new CaptureError(
        'blocked_address',
        `Host "${hostname}" is a blocked address literal.`,
      )
    }
    return
  }

  let addresses: string[]
  try {
    const results = await lookup(hostname, { all: true })
    addresses = results.map((r) => r.address)
  } catch (error) {
    throw new CaptureError('fetch_failed', `DNS resolution failed for "${hostname}".`, {
      cause: error,
    })
  }

  // Fail closed: the outgoing connection could land on any address DNS
  // returned (Node/undici, like most stacks, does not let a caller pick
  // which), so if any of them is private/loopback/link-local the whole
  // hostname is untrusted, not just the addresses that happen to be public.
  if (addresses.length === 0 || addresses.some((address) => isBlockedAddress(address))) {
    throw new CaptureError(
      'blocked_address',
      `Host "${hostname}" resolves to a blocked address.`,
    )
  }
}

// ---------------------------------------------------------------------------
// Fetch with redirect and size guarding
// ---------------------------------------------------------------------------

const DEFAULT_TIMEOUT_MS = 20_000
const DEFAULT_MAX_REDIRECTS = 3

const CONTENT_TYPE_EXTENSIONS: Readonly<Record<string, string>> = {
  'text/html': 'html',
  'text/plain': 'txt',
  'application/pdf': 'pdf',
  'application/json': 'json',
  'application/xml': 'xml',
  'text/xml': 'xml',
}

function normalizeContentType(header: string): string {
  return (header.split(';')[0] ?? '').trim().toLowerCase()
}

interface GuardedFetchResult {
  response: Response
  finalUrl: URL
}

/**
 * Fetches `initialUrl`, following redirects manually (never letting `fetch`
 * auto-follow them) so every hop can be re-validated before it is requested.
 * `initialUrl` must already have passed `parseAndValidateUrl` and
 * `assertHostnameResolvesSafely`.
 */
async function guardedFetch(
  initialUrl: URL,
  options: { timeoutMs: number; maxRedirects: number },
): Promise<GuardedFetchResult> {
  let currentUrl = initialUrl
  let redirectsFollowed = 0

  for (;;) {
    let response: Response
    try {
      response = await fetch(currentUrl.toString(), {
        redirect: 'manual',
        signal: AbortSignal.timeout(options.timeoutMs),
        headers: { 'User-Agent': sourceFetchUserAgent() },
      })
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new CaptureError('timeout', `Fetching "${currentUrl.toString()}" timed out.`, {
          cause: error,
        })
      }
      throw new CaptureError('fetch_failed', `Fetching "${currentUrl.toString()}" failed.`, {
        cause: error,
      })
    }

    const isRedirect = response.status >= 300 && response.status < 400
    if (!isRedirect) {
      return { response, finalUrl: currentUrl }
    }

    redirectsFollowed += 1
    if (redirectsFollowed > options.maxRedirects) {
      throw new CaptureError(
        'too_many_redirects',
        `Exceeded the ${options.maxRedirects}-redirect cap fetching "${initialUrl.toString()}".`,
      )
    }

    const location = response.headers.get('location')
    if (!location) {
      throw new CaptureError(
        'fetch_failed',
        `Redirect response from "${currentUrl.toString()}" had no Location header.`,
      )
    }

    // Redirect targets are re-run through the exact same URL and DNS checks
    // as the original URL: a public first hop proves nothing about where the
    // second hop points.
    const nextUrl = parseAndValidateUrl(new URL(location, currentUrl).toString())
    await assertHostnameResolvesSafely(nextUrl)
    currentUrl = nextUrl
  }
}

/**
 * Reads `response`'s body while enforcing `limit` against the bytes actually
 * received, not the declared Content-Length — a server can lie about, omit,
 * or understate that header, and only counting streamed bytes is safe
 * against all three.
 */
async function readBodyWithLimit(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) {
    return Buffer.alloc(0)
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value && value.byteLength > 0) {
      total += value.byteLength
      if (total > limit) {
        await reader.cancel().catch(() => undefined)
        throw new CaptureError('too_large', `Response body exceeded the ${limit} byte cap.`)
      }
      chunks.push(value)
    }
  }

  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))
}

function buildStorageKey(date: Date, sha256: string, extension: string): string {
  const yyyy = date.getUTCFullYear().toString().padStart(4, '0')
  const mm = (date.getUTCMonth() + 1).toString().padStart(2, '0')
  // The captured bytes' own digest names the object; the source URL's path is
  // never reflected into the key, so an attacker-controlled path cannot be
  // used to collide with or overwrite an unrelated object.
  return `sources/${yyyy}/${mm}/${sha256}.${extension}`
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

interface InsertSourceParams {
  storageKey: string
  contentSha256: string
  contentType: string
  byteSize: number
  url: string
  sourceType: SourceType
  platformId: string | null
  title: string | null
  publisher: string | null
  capturedAt: Date
  capturedBy: string | null
  actorType: 'user' | 'system'
}

async function insertSourceRow(params: InsertSourceParams): Promise<SourceRow> {
  return transaction(async (client) => {
    // ON CONFLICT DO NOTHING rather than a pre-check SELECT: the unique index
    // on storage_key is the only thing that can atomically decide who wins a
    // race between two concurrent captures of identical bytes, so the INSERT
    // itself has to be the arbiter.
    const inserted = await client.query<SourceRow>(
      `INSERT INTO sources
         (platform_id, url, title, publisher, source_type, storage_key,
          content_sha256, content_type, byte_size, captured_at, captured_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (storage_key) DO NOTHING
       RETURNING *`,
      [
        params.platformId,
        params.url,
        params.title,
        params.publisher,
        params.sourceType,
        params.storageKey,
        params.contentSha256,
        params.contentType,
        params.byteSize,
        params.capturedAt,
        params.capturedBy,
      ],
    )

    let row = inserted.rows[0]
    let duplicate = false

    if (!row) {
      // Identical content was already captured (same storage_key): return
      // that row rather than erroring, because the same bytes captured twice
      // are the same evidence, not two pieces of it.
      const existing = await client.query<SourceRow>(
        'SELECT * FROM sources WHERE storage_key = $1',
        [params.storageKey],
      )
      row = existing.rows[0]
      duplicate = true
    }

    if (!row) {
      throw new CaptureError(
        'fetch_failed',
        `Insert for storage_key "${params.storageKey}" produced no row and none was found on conflict.`,
      )
    }

    // Audit is INSERT-only by grant, so this row is the permanent record that
    // the capture happened, independent of whether it created new evidence
    // or pointed at evidence that already existed.
    await client.query(
      `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, detail)
       VALUES ($1,$2,'source.captured',$3,$4,$5)`,
      [
        params.actorType,
        params.capturedBy,
        'source',
        row.id,
        JSON.stringify({
          url: params.url,
          storageKey: params.storageKey,
          contentSha256: params.contentSha256,
          duplicate,
        }),
      ],
    )

    return row
  })
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Fetches a public web page, stores its exact bytes in R2, and inserts an
 * immutable `sources` row. Throws `CaptureError` for every way the fetch can
 * fail or be refused; never returns a partial or best-effort result.
 */
export async function captureSource(input: CaptureSourceInput): Promise<SourceRow> {
  const capturedAt = new Date()
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxRedirects = input.maxRedirects ?? DEFAULT_MAX_REDIRECTS
  const limit = maxFetchBytes()

  const initialUrl = parseAndValidateUrl(input.url)
  await assertHostnameResolvesSafely(initialUrl)

  const { response, finalUrl } = await guardedFetch(initialUrl, { timeoutMs, maxRedirects })

  if (!response.ok) {
    throw new CaptureError(
      'http_error',
      `Upstream returned HTTP ${response.status} for "${finalUrl.toString()}".`,
    )
  }

  const contentType = normalizeContentType(response.headers.get('content-type') ?? '')
  const extension = CONTENT_TYPE_EXTENSIONS[contentType]
  if (!extension) {
    throw new CaptureError(
      'unsupported_content_type',
      `Content type "${contentType || '(none)'}" is not on the capture allowlist.`,
    )
  }

  // Checked before the body is read so an obviously oversized response never
  // starts streaming, but this is a fast-path only — content-length can lie,
  // so readBodyWithLimit enforces the real cap against actual bytes too.
  const declaredLength = Number.parseInt(response.headers.get('content-length') ?? '', 10)
  if (Number.isFinite(declaredLength) && declaredLength > limit) {
    throw new CaptureError(
      'too_large',
      `Declared content-length ${declaredLength} exceeds the ${limit} byte cap.`,
    )
  }

  const body = await readBodyWithLimit(response, limit)
  const sha256 = createHash('sha256').update(body).digest('hex')
  const storageKey = buildStorageKey(capturedAt, sha256, extension)

  // putObject recomputes and verifies this sha256 itself before it ever
  // reaches R2 — this call cannot silently store a different digest than the
  // one recorded below.
  await getStorage().putObject({ key: storageKey, body, contentType, sha256 })

  return insertSourceRow({
    storageKey,
    contentSha256: sha256,
    contentType,
    byteSize: body.byteLength,
    // The row records the URL that actually produced these bytes, which
    // after redirects is finalUrl rather than the operator-supplied input.url.
    url: finalUrl.toString(),
    sourceType: input.sourceType,
    platformId: input.platformId ?? null,
    title: input.title ?? null,
    publisher: input.publisher ?? null,
    capturedAt,
    capturedBy: input.capturedBy ?? null,
    actorType: input.actorType ?? 'system',
  })
}

/**
 * Stores an operator-written note as a `manual_note` source, so a fact
 * learned from a phone call or an email still has a captured artefact behind
 * it rather than resting on an unrecorded claim.
 */
export async function captureManualNote(input: CaptureManualNoteInput): Promise<SourceRow> {
  const reference = input.reference.trim()
  const noteText = input.noteText.trim()

  if (reference.length === 0) {
    throw new CaptureError(
      'invalid_input',
      'A manual note requires a non-empty reference describing its origin.',
    )
  }
  if (noteText.length === 0) {
    throw new CaptureError('invalid_input', 'A manual note requires non-empty text.')
  }

  const capturedAt = new Date()
  const body = Buffer.from(noteText, 'utf8')
  const sha256 = createHash('sha256').update(body).digest('hex')
  const contentType = 'text/plain'
  // text/plain is always in CONTENT_TYPE_EXTENSIONS; this guard exists so a
  // future edit that removes it fails loudly here instead of writing a row
  // with an undefined extension.
  const extension = CONTENT_TYPE_EXTENSIONS[contentType]
  if (!extension) {
    throw new CaptureError(
      'unsupported_content_type',
      'text/plain is unexpectedly not in the capture allowlist.',
    )
  }
  const storageKey = buildStorageKey(capturedAt, sha256, extension)

  await getStorage().putObject({ key: storageKey, body, contentType, sha256 })

  return insertSourceRow({
    storageKey,
    contentSha256: sha256,
    contentType,
    byteSize: body.byteLength,
    url: reference,
    sourceType: 'manual_note',
    platformId: input.platformId ?? null,
    title: input.title ?? null,
    publisher: input.publisher ?? null,
    capturedAt,
    capturedBy: input.capturedBy ?? null,
    actorType: input.actorType ?? 'user',
  })
}
