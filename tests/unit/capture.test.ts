/**
 * Evidence capture tests.
 *
 * No network and no database: `fetch`, DNS resolution, storage, and the
 * database are all mocked. The point of this file is the SSRF boundary
 * (address blocking, redirect re-validation, size enforcement) and the
 * duplicate-storage-key/idempotent-insert behaviour — not exercising real R2
 * or Postgres.
 */
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { lookupMock } = vi.hoisted(() => ({ lookupMock: vi.fn() }))
vi.mock('node:dns/promises', () => ({ lookup: lookupMock }))

const { putObjectMock } = vi.hoisted(() => ({ putObjectMock: vi.fn() }))
vi.mock('../../src/lib/storage', () => ({
  getStorage: () => ({ putObject: putObjectMock }),
}))

const { sqlMock, sqlOneMock, transactionMock, clientQuery } = vi.hoisted(() => {
  const clientQuery = vi.fn()
  return {
    sqlMock: vi.fn(),
    sqlOneMock: vi.fn(),
    clientQuery,
    transactionMock: vi.fn(async (fn: (c: unknown) => Promise<unknown>) =>
      fn({ query: clientQuery }),
    ),
  }
})
vi.mock('../../src/lib/db', () => ({
  sql: sqlMock,
  sqlOne: sqlOneMock,
  transaction: transactionMock,
}))

import { CaptureError, captureManualNote, captureSource, isBlockedAddress } from '../../src/lib/evidence/capture'

const fetchMock = vi.fn()

/** Chunks `bytes` through a real ReadableStream so readBodyWithLimit exercises actual streaming. */
function streamOf(bytes: Uint8Array, chunkSize = 8): ReadableStream<Uint8Array> {
  let offset = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close()
        return
      }
      const chunk = bytes.slice(offset, offset + chunkSize)
      offset += chunk.length
      controller.enqueue(chunk)
    },
  })
}

function htmlResponse(body: string, extraHeaders: Record<string, string> = {}): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/html', ...extraHeaders },
  })
}

function redirectResponse(location: string): Response {
  return new Response(null, { status: 302, headers: { location } })
}

beforeEach(() => {
  lookupMock.mockReset()
  putObjectMock.mockReset()
  putObjectMock.mockResolvedValue({ key: 'ignored', sha256: 'ignored', byteSize: 0 })
  sqlMock.mockReset()
  sqlOneMock.mockReset()
  clientQuery.mockReset()
  transactionMock.mockReset()
  transactionMock.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) =>
    fn({ query: clientQuery }),
  )
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  delete process.env['MAX_FETCH_BYTES']
})

// ---------------------------------------------------------------------------
// isBlockedAddress
// ---------------------------------------------------------------------------

describe('isBlockedAddress', () => {
  const cases: Array<[string, boolean]> = [
    ['127.0.0.1', true],
    ['10.0.0.1', true],
    ['172.16.0.1', true],
    ['172.32.0.1', false],
    ['192.168.1.1', true],
    ['169.254.169.254', true],
    ['::1', true],
    ['fe80::1', true],
    ['fc00::1', true],
    ['::ffff:127.0.0.1', true],
    ['93.184.216.34', false],
  ]

  for (const [address, expected] of cases) {
    it(`${expected ? 'blocks' : 'allows'} ${address}`, () => {
      expect(isBlockedAddress(address)).toBe(expected)
    })
  }
})

// ---------------------------------------------------------------------------
// URL scheme and reserved-name rejection
// ---------------------------------------------------------------------------

describe('captureSource — URL validation', () => {
  it('rejects file:, data:, and javascript: URLs before touching DNS or fetch', async () => {
    for (const url of ['file:///etc/passwd', 'data:text/html,<b>x</b>', 'javascript:alert(1)']) {
      await expect(
        captureSource({ url, sourceType: 'third_party' }),
      ).rejects.toMatchObject({ code: 'invalid_url' })
    }
    expect(lookupMock).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects a malformed URL string', async () => {
    await expect(
      captureSource({ url: 'not a url', sourceType: 'third_party' }),
    ).rejects.toMatchObject({ code: 'invalid_url' })
  })

  it('rejects localhost, a .localhost/.internal/.local hostname, without a DNS lookup', async () => {
    for (const url of [
      'http://localhost/admin',
      'http://foo.localhost/admin',
      'http://service.internal/admin',
      'http://printer.local/admin',
    ]) {
      await expect(
        captureSource({ url, sourceType: 'third_party' }),
      ).rejects.toMatchObject({ code: 'blocked_address' })
    }
    expect(lookupMock).not.toHaveBeenCalled()
  })

  it('rejects a literal blocked IP host without a DNS lookup', async () => {
    await expect(
      captureSource({ url: 'http://127.0.0.1/admin', sourceType: 'third_party' }),
    ).rejects.toMatchObject({ code: 'blocked_address' })
    expect(lookupMock).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// DNS-based SSRF checks
// ---------------------------------------------------------------------------

describe('captureSource — DNS resolution checks', () => {
  it('rejects a URL whose DNS resolves to a private address', async () => {
    lookupMock.mockResolvedValueOnce([{ address: '10.0.0.5', family: 4 }])

    await expect(
      captureSource({ url: 'https://internal.example.com/page', sourceType: 'third_party' }),
    ).rejects.toMatchObject({ code: 'blocked_address' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects a redirect that lands on a private address after a public first hop', async () => {
    lookupMock
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]) // public first hop
      .mockResolvedValueOnce([{ address: '169.254.169.254', family: 4 }]) // redirect target

    fetchMock.mockResolvedValueOnce(redirectResponse('http://metadata.internal-svc.example/creds'))

    await expect(
      captureSource({ url: 'https://public.example.com/start', sourceType: 'third_party' }),
    ).rejects.toMatchObject({ code: 'blocked_address' })

    // The redirect response was read, but the blocked second hop must never be fetched.
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(lookupMock).toHaveBeenCalledTimes(2)
  })

  it('rejects more than 3 redirect hops, re-validating DNS on every hop', async () => {
    lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
    fetchMock.mockResolvedValue(redirectResponse('https://hop.example.com/next'))

    await expect(
      captureSource({ url: 'https://hop.example.com/start', sourceType: 'third_party' }),
    ).rejects.toMatchObject({ code: 'too_many_redirects' })

    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(lookupMock).toHaveBeenCalledTimes(4)
  })

  it('follows up to 3 redirects to a public target and succeeds', async () => {
    lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
    fetchMock
      .mockResolvedValueOnce(redirectResponse('https://hop.example.com/1'))
      .mockResolvedValueOnce(redirectResponse('https://hop.example.com/2'))
      .mockResolvedValueOnce(redirectResponse('https://hop.example.com/3'))
      .mockResolvedValueOnce(htmlResponse('<html>ok</html>'))

    clientQuery
      .mockResolvedValueOnce({ rows: [{ id: 'src-1', storage_key: 'k', content_sha256: 'x' }] })
      .mockResolvedValueOnce({ rows: [] })

    const row = await captureSource({
      url: 'https://hop.example.com/start',
      sourceType: 'third_party',
    })

    expect(row.id).toBe('src-1')
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })
})

// ---------------------------------------------------------------------------
// Size enforcement
// ---------------------------------------------------------------------------

describe('captureSource — size limits', () => {
  it('rejects an over-large body by the declared Content-Length header, before reading the body', async () => {
    process.env['MAX_FETCH_BYTES'] = '100'
    lookupMock.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
    fetchMock.mockResolvedValueOnce(
      htmlResponse('irrelevant body', { 'content-length': '999999' }),
    )

    await expect(
      captureSource({ url: 'https://public.example.com/big', sourceType: 'third_party' }),
    ).rejects.toMatchObject({ code: 'too_large' })
  })

  it('rejects a body exceeding the cap by actual streamed bytes when Content-Length is absent', async () => {
    process.env['MAX_FETCH_BYTES'] = '32'
    lookupMock.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
    const bigBody = new Uint8Array(200).fill(97) // 'a' repeated, well over the 32-byte cap
    fetchMock.mockResolvedValueOnce(
      new Response(streamOf(bigBody), { status: 200, headers: { 'content-type': 'text/html' } }),
    )

    await expect(
      captureSource({ url: 'https://public.example.com/big', sourceType: 'third_party' }),
    ).rejects.toMatchObject({ code: 'too_large' })
  })

  it('rejects a body exceeding the cap when Content-Length lies about the size', async () => {
    process.env['MAX_FETCH_BYTES'] = '32'
    lookupMock.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
    const bigBody = new Uint8Array(200).fill(98)
    fetchMock.mockResolvedValueOnce(
      new Response(streamOf(bigBody), {
        status: 200,
        headers: { 'content-type': 'text/html', 'content-length': '5' },
      }),
    )

    await expect(
      captureSource({ url: 'https://public.example.com/big', sourceType: 'third_party' }),
    ).rejects.toMatchObject({ code: 'too_large' })
  })
})

// ---------------------------------------------------------------------------
// Content type allowlist
// ---------------------------------------------------------------------------

describe('captureSource — content type', () => {
  it('rejects a disallowed content type', async () => {
    lookupMock.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
    fetchMock.mockResolvedValueOnce(
      new Response('binary', { status: 200, headers: { 'content-type': 'application/octet-stream' } }),
    )

    await expect(
      captureSource({ url: 'https://public.example.com/file', sourceType: 'third_party' }),
    ).rejects.toMatchObject({ code: 'unsupported_content_type' })
  })
})

// ---------------------------------------------------------------------------
// HTTP and network failure mapping
// ---------------------------------------------------------------------------

describe('captureSource — failure mapping', () => {
  it('maps a non-2xx upstream response to http_error', async () => {
    lookupMock.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
    fetchMock.mockResolvedValueOnce(
      new Response('not found', { status: 404, headers: { 'content-type': 'text/html' } }),
    )

    await expect(
      captureSource({ url: 'https://public.example.com/missing', sourceType: 'third_party' }),
    ).rejects.toMatchObject({ code: 'http_error' })
  })

  it('maps a network error to fetch_failed', async () => {
    lookupMock.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
    fetchMock.mockRejectedValueOnce(new Error('ECONNRESET'))

    await expect(
      captureSource({ url: 'https://public.example.com/down', sourceType: 'third_party' }),
    ).rejects.toMatchObject({ code: 'fetch_failed' })
  })

  it('maps an abort/timeout error to timeout', async () => {
    lookupMock.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
    const timeoutError = new Error('The operation was aborted due to timeout')
    timeoutError.name = 'TimeoutError'
    fetchMock.mockRejectedValueOnce(timeoutError)

    await expect(
      captureSource({ url: 'https://public.example.com/slow', sourceType: 'third_party' }),
    ).rejects.toMatchObject({ code: 'timeout' })
  })
})

// ---------------------------------------------------------------------------
// Happy path — storage key, digest, persistence
// ---------------------------------------------------------------------------

describe('captureSource — success path', () => {
  it('stores under a sha256-derived key and inserts a sources row with matching content_sha256', async () => {
    lookupMock.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
    const body = '<html><body>Pricing: $20/mo</body></html>'
    fetchMock.mockResolvedValueOnce(htmlResponse(body))

    const expectedSha256 = createHash('sha256').update(Buffer.from(body, 'utf8')).digest('hex')

    clientQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'src-1',
            storage_key: `sources/2026/08/${expectedSha256}.html`,
            content_sha256: expectedSha256,
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] }) // audit insert

    const row = await captureSource({
      url: 'https://public.example.com/pricing',
      sourceType: 'vendor_pricing',
      capturedBy: 'user-1',
    })

    expect(row.content_sha256).toBe(expectedSha256)
    expect(putObjectMock).toHaveBeenCalledTimes(1)
    const putCall = putObjectMock.mock.calls[0]?.[0] as { key: string; sha256: string; contentType: string }
    expect(putCall.key).toMatch(new RegExp(`^sources/\\d{4}/\\d{2}/${expectedSha256}\\.html$`))
    expect(putCall.sha256).toBe(expectedSha256)
    expect(putCall.contentType).toBe('text/html')

    const insertCall = clientQuery.mock.calls[0]
    expect(String(insertCall?.[0])).toContain('INSERT INTO sources')
    expect(String(insertCall?.[0])).toContain('ON CONFLICT (storage_key) DO NOTHING')
    const insertParams = insertCall?.[1] as unknown[]
    expect(insertParams[6]).toBe(expectedSha256) // content_sha256 is the 7th placeholder

    const auditCall = clientQuery.mock.calls[1]
    expect(String(auditCall?.[0])).toContain('INSERT INTO audit_log')
    expect(String(auditCall?.[0])).toContain("'source.captured'")
  })

  it('sends the configured User-Agent header', async () => {
    lookupMock.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
    fetchMock.mockResolvedValueOnce(htmlResponse('<html>ok</html>'))
    clientQuery
      .mockResolvedValueOnce({ rows: [{ id: 'src-1', content_sha256: 'x' }] })
      .mockResolvedValueOnce({ rows: [] })

    await captureSource({ url: 'https://public.example.com/page', sourceType: 'third_party' })

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    const headers = init.headers as Record<string, string>
    expect(headers['User-Agent']).toContain('PersonalAgentsBot')
  })

  it('returns the existing row on a duplicate storage_key instead of inserting a new one', async () => {
    lookupMock.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
    const body = '<html>duplicate</html>'
    fetchMock.mockResolvedValueOnce(htmlResponse(body))

    const existingRow = {
      id: 'src-existing',
      storage_key: 'sources/2026/08/duplicate.html',
      content_sha256: createHash('sha256').update(Buffer.from(body, 'utf8')).digest('hex'),
    }

    clientQuery
      .mockResolvedValueOnce({ rows: [] }) // ON CONFLICT DO NOTHING: no row returned
      .mockResolvedValueOnce({ rows: [existingRow] }) // SELECT existing row
      .mockResolvedValueOnce({ rows: [] }) // audit insert still happens

    const row = await captureSource({
      url: 'https://public.example.com/dup',
      sourceType: 'third_party',
    })

    expect(row.id).toBe('src-existing')
    expect(String(clientQuery.mock.calls[1]?.[0])).toContain('SELECT * FROM sources WHERE storage_key')
    // The audit row is still written, recording that the capture happened even
    // though it produced no new evidence row.
    const auditDetail = JSON.parse((clientQuery.mock.calls[2]?.[1] as unknown[])[4] as string) as {
      duplicate: boolean
    }
    expect(auditDetail.duplicate).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// captureManualNote
// ---------------------------------------------------------------------------

describe('captureManualNote', () => {
  it('stores the note text as the artefact and inserts a manual_note source', async () => {
    clientQuery
      .mockResolvedValueOnce({ rows: [{ id: 'note-1', source_type: 'manual_note' }] })
      .mockResolvedValueOnce({ rows: [] })

    const row = await captureManualNote({
      reference: 'Phone call with Acme sales, 2026-08-05',
      noteText: 'Acme confirmed the Pro plan is $20/month, billed monthly.',
      capturedBy: 'user-1',
    })

    expect(row.id).toBe('note-1')
    expect(putObjectMock).toHaveBeenCalledTimes(1)
    const putCall = putObjectMock.mock.calls[0]?.[0] as { contentType: string; key: string }
    expect(putCall.contentType).toBe('text/plain')
    expect(putCall.key).toMatch(/^sources\/\d{4}\/\d{2}\/[0-9a-f]{64}\.txt$/)

    const insertParams = clientQuery.mock.calls[0]?.[1] as unknown[]
    expect(insertParams[1]).toBe('Phone call with Acme sales, 2026-08-05') // url column
    expect(insertParams[4]).toBe('manual_note') // source_type column
  })

  it('rejects an empty note or reference without touching storage or the database', async () => {
    await expect(
      captureManualNote({ reference: '', noteText: 'something' }),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(
      captureManualNote({ reference: 'Call with Acme', noteText: '   ' }),
    ).rejects.toMatchObject({ code: 'invalid_input' })

    expect(putObjectMock).not.toHaveBeenCalled()
    expect(transactionMock).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// CaptureError shape
// ---------------------------------------------------------------------------

describe('CaptureError', () => {
  it('carries a machine-readable code and preserves the cause', () => {
    const cause = new Error('root cause')
    const error = new CaptureError('fetch_failed', 'fetch failed', { cause })
    expect(error.code).toBe('fetch_failed')
    expect(error.cause).toBe(cause)
    expect(error.name).toBe('CaptureError')
  })
})
