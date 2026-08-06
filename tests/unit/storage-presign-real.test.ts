/**
 * What a presigned upload URL ACTUALLY contains (src/lib/storage/r2.ts).
 *
 * Every other storage test mocks `getSignedUrl` away and then asserts against
 * `requiredHeaders` — an object literal this repository hand-builds next to the
 * signing call, derived from the signature in no way at all. That is how two
 * false claims survived review: that the URL pins Content-Type (it does not),
 * and that the URL is usable (it was not — the SDK hoisted a CRC32 of an empty
 * body into it, which a real R2 PUT rejects).
 *
 * So this file signs for real. SigV4 is local HMAC: dummy credentials, no
 * network, no bucket, nothing provisioned. It parses the resulting URL and
 * asserts its shape, which is the only level at which those two properties are
 * checkable.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { R2StorageAdapter } from '../../src/lib/storage/r2'

const ENV_KEYS = [
  'R2_ACCOUNT_ID',
  'R2_ENDPOINT',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_REGION',
  'TEST_PRESIGN_BUCKET',
] as const

const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key]
  // Structurally valid and entirely fictional. Signing needs a secret to run
  // HMAC over; it never contacts anything.
  process.env.R2_ACCOUNT_ID = 'acct0000000000000000000000000000'
  process.env.R2_ENDPOINT = 'https://acct0000000000000000000000000000.r2.cloudflarestorage.com'
  process.env.R2_ACCESS_KEY_ID = 'TESTACCESSKEYID0000'
  process.env.R2_SECRET_ACCESS_KEY = 'test-secret-access-key-not-real'
  process.env.R2_REGION = 'auto'
  process.env.TEST_PRESIGN_BUCKET = 'personalagents-test-bucket'
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})

async function signUpload(expiresInSeconds = 900): Promise<URL> {
  const adapter = new R2StorageAdapter('TEST_PRESIGN_BUCKET')
  const result = await adapter.presignUpload({
    key: 'uploads/2026/08/11111111-1111-4111-8111-111111111111.md',
    contentType: 'text/markdown',
    byteSize: 4096,
    expiresInSeconds,
  })
  return new URL(result.url)
}

describe('presignUpload, signed for real', () => {
  it('hoists no x-amz-checksum-* parameter into the URL', async () => {
    const url = await signUpload()

    // The regression this test exists for. The SDK's WHEN_SUPPORTED default
    // serialises a PutObjectCommand whose Body is undefined, computes CRC32 of
    // zero bytes, and pins `x-amz-checksum-crc32=AAAAAA==` into the query
    // string. The browser then PUTs the real file, whose CRC32 is something
    // else, and R2 refuses it — so the feature's happy path never worked. The
    // client is constructed with requestChecksumCalculation: 'WHEN_REQUIRED'.
    const checksumParams = [...url.searchParams.keys()].filter((name) =>
      name.toLowerCase().startsWith('x-amz-checksum-'),
    )
    expect(checksumParams).toEqual([])
    expect(url.searchParams.has('x-amz-sdk-checksum-algorithm')).toBe(false)
  })

  it('signs content-length, so the URL is only valid at the reserved size', async () => {
    const url = await signUpload()

    const signed = (url.searchParams.get('X-Amz-SignedHeaders') ?? '')
      .split(';')
      .map((name) => name.trim().toLowerCase())

    expect(signed).toContain('content-length')
    expect(signed).toContain('host')
  })

  it('does NOT sign content-type — the property two comments used to claim', async () => {
    const url = await signUpload()

    const signed = (url.searchParams.get('X-Amz-SignedHeaders') ?? '')
      .split(';')
      .map((name) => name.trim().toLowerCase())

    // `@aws-sdk/s3-request-presigner` marks content-type unsignable
    // unconditionally, so the holder of this URL may PUT any media type. This
    // assertion is not aspirational — it pins the fact that the media type has
    // to be enforced elsewhere, which `finalizeReportUpload` does by re-reading
    // the stored object's type. If a future SDK starts signing it, this test
    // fails and the comments in r2.ts and upload.ts have to be revisited.
    expect(signed).not.toContain('content-type')
  })

  it('carries exactly the requested expiry', async () => {
    const url = await signUpload(600)
    expect(url.searchParams.get('X-Amz-Expires')).toBe('600')
  })

  it('discloses the bucket, endpoint host, and access key id — but never the secret', async () => {
    const url = await signUpload()

    // Stated as a test because a comment in actions.ts once claimed the
    // opposite. A SigV4 URL is addressed to the bucket and names the key id in
    // its credential scope; that is structural and cannot be withheld.
    expect(url.host).toContain('personalagents-test-bucket')
    expect(url.host).toContain('acct0000000000000000000000000000')
    expect(url.searchParams.get('X-Amz-Credential')).toContain('TESTACCESSKEYID0000')

    // What must never appear: the secret. Only a signature derived from it.
    expect(url.toString()).not.toContain('test-secret-access-key-not-real')
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/)
  })
})
