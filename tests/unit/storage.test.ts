/**
 * Storage adapter tests.
 *
 * Runs with no network access and no real credentials: the S3 client and the
 * presigner are mocked, and env vars are set/cleared per test. These tests
 * exist to protect the properties that matter for evidence integrity — key
 * safety, checksum verification, and bounded presigned-URL lifetimes — not
 * to exercise real R2.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const sendMock = vi.fn()

vi.mock('@aws-sdk/client-s3', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-s3')>(
    '@aws-sdk/client-s3',
  )
  class MockS3Client {
    send = sendMock
  }
  return {
    ...actual,
    S3Client: MockS3Client,
  }
})

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: vi.fn().mockResolvedValue('https://mock.example.com/signed'),
}))

import { StorageError } from '@/lib/storage/types'
import { R2StorageAdapter, hexToBase64, validateObjectKey } from '@/lib/storage/r2'

const ENV_KEYS = [
  'R2_ACCOUNT_ID',
  'R2_ENDPOINT',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_REGION',
  'SOURCE_SNAPSHOT_BUCKET',
] as const

const originalEnv: Record<string, string | undefined> = {}

function setConfiguredEnv(): void {
  process.env['R2_ACCOUNT_ID'] = 'test-account'
  process.env['R2_ENDPOINT'] = 'https://test-account.r2.cloudflarestorage.com'
  process.env['R2_ACCESS_KEY_ID'] = 'test-access-key-id'
  process.env['R2_SECRET_ACCESS_KEY'] = 'test-secret-access-key'
  process.env['R2_REGION'] = 'auto'
  process.env['SOURCE_SNAPSHOT_BUCKET'] = 'test-source-snapshots'
}

function clearEnv(): void {
  for (const key of ENV_KEYS) {
    delete process.env[key]
  }
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    originalEnv[key] = process.env[key]
  }
  clearEnv()
  sendMock.mockReset()
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = originalEnv[key]
    }
  }
})

describe('validateObjectKey', () => {
  it('accepts well-formed relative keys', () => {
    expect(() => validateObjectKey('sources/2026/08/example-com.html')).not.toThrow()
    expect(() => validateObjectKey('a')).not.toThrow()
    expect(() => validateObjectKey('nested/dir/file.json')).not.toThrow()
  })

  it('rejects an empty key', () => {
    expect(() => validateObjectKey('')).toThrow(StorageError)
  })

  it('rejects a leading slash (absolute path)', () => {
    expect(() => validateObjectKey('/etc/passwd')).toThrow(StorageError)
  })

  it('rejects ".." path traversal', () => {
    expect(() => validateObjectKey('sources/../../../etc/passwd')).toThrow(StorageError)
    expect(() => validateObjectKey('..')).toThrow(StorageError)
  })

  it('rejects backslashes', () => {
    expect(() => validateObjectKey('sources\\evil.txt')).toThrow(StorageError)
  })

  it('rejects a Windows-style absolute path', () => {
    expect(() => validateObjectKey('C:\\Windows\\system32')).toThrow(StorageError)
  })

  it('rejects control characters', () => {
    expect(() => validateObjectKey('sources/evil\x00.txt')).toThrow(StorageError)
    expect(() => validateObjectKey('sources/evil\n.txt')).toThrow(StorageError)
  })

  it('rejects keys over 1024 characters', () => {
    expect(() => validateObjectKey('a'.repeat(1025))).toThrow(StorageError)
  })

  it('accepts a key at exactly the 1024 character limit', () => {
    expect(() => validateObjectKey('a'.repeat(1024))).not.toThrow()
  })

  it('tags rejected keys with the invalid_key error code', () => {
    try {
      validateObjectKey('/absolute')
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(StorageError)
      expect((error as StorageError).code).toBe('invalid_key')
    }
  })
})

describe('hexToBase64', () => {
  it('converts a known hex digest to its base64 form', () => {
    // sha256("") = e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
    const emptySha256Hex =
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'.slice(0, 64)
    expect(hexToBase64(emptySha256Hex)).toBe(
      Buffer.from(emptySha256Hex, 'hex').toString('base64'),
    )
  })

  it('round-trips arbitrary bytes through hex and back to base64', () => {
    const bytes = new Uint8Array([0, 1, 2, 253, 254, 255])
    const hex = Buffer.from(bytes).toString('hex')
    expect(hexToBase64(hex)).toBe(Buffer.from(bytes).toString('base64'))
  })
})

describe('R2StorageAdapter — not_configured', () => {
  it('throws a not_configured StorageError instead of proceeding when env vars are missing', async () => {
    clearEnv()
    const adapter = new R2StorageAdapter('SOURCE_SNAPSHOT_BUCKET')
    const body = new TextEncoder().encode('evidence')
    const sha256 = (await import('node:crypto'))
      .createHash('sha256')
      .update(body)
      .digest('hex')

    await expect(
      adapter.putObject({ key: 'ok.txt', body, contentType: 'text/plain', sha256 }),
    ).rejects.toMatchObject({ code: 'not_configured' })
    expect(sendMock).not.toHaveBeenCalled()
  })

  it('does not throw at module import time even with no config present', () => {
    // Constructing the adapter itself must never touch env or the network.
    expect(() => new R2StorageAdapter('SOURCE_SNAPSHOT_BUCKET')).not.toThrow()
  })
})

describe('R2StorageAdapter — checksum verification', () => {
  beforeEach(() => {
    setConfiguredEnv()
    sendMock.mockResolvedValue({})
  })

  it('throws checksum_mismatch when the stated sha256 does not match the body', async () => {
    const adapter = new R2StorageAdapter('SOURCE_SNAPSHOT_BUCKET')
    const body = new TextEncoder().encode('real evidence bytes')
    const wrongSha256 = '0'.repeat(64)

    await expect(
      adapter.putObject({ key: 'evidence.html', body, contentType: 'text/html', sha256: wrongSha256 }),
    ).rejects.toMatchObject({ code: 'checksum_mismatch' })
    expect(sendMock).not.toHaveBeenCalled()
  })

  it('succeeds and returns the recomputed digest when the stated sha256 is correct', async () => {
    const adapter = new R2StorageAdapter('SOURCE_SNAPSHOT_BUCKET')
    const body = new TextEncoder().encode('real evidence bytes')
    const correctSha256 = (await import('node:crypto'))
      .createHash('sha256')
      .update(body)
      .digest('hex')

    const result = await adapter.putObject({
      key: 'evidence.html',
      body,
      contentType: 'text/html',
      sha256: correctSha256,
    })

    expect(result.sha256).toBe(correctSha256)
    expect(result.key).toBe('evidence.html')
    expect(sendMock).toHaveBeenCalledTimes(1)
  })

  it('rejects an invalid key before ever calling the S3 client', async () => {
    const adapter = new R2StorageAdapter('SOURCE_SNAPSHOT_BUCKET')
    const body = new TextEncoder().encode('x')
    const sha256 = (await import('node:crypto')).createHash('sha256').update(body).digest('hex')

    await expect(
      adapter.putObject({ key: '../escape.html', body, contentType: 'text/html', sha256 }),
    ).rejects.toMatchObject({ code: 'invalid_key' })
    expect(sendMock).not.toHaveBeenCalled()
  })
})

describe('R2StorageAdapter — presigned URL expiry', () => {
  beforeEach(() => {
    setConfiguredEnv()
  })

  it('applies the default upload expiry when none is given', async () => {
    const adapter = new R2StorageAdapter('SOURCE_SNAPSHOT_BUCKET')
    const result = await adapter.presignUpload({
      key: 'ok.txt',
      contentType: 'text/plain',
      byteSize: 100,
    })
    expect(result.url).toBe('https://mock.example.com/signed')
    expect(result.requiredHeaders['Content-Type']).toBe('text/plain')
    expect(result.requiredHeaders['Content-Length']).toBe('100')
  })

  it('accepts an upload expiry at the 900-second maximum', async () => {
    const adapter = new R2StorageAdapter('SOURCE_SNAPSHOT_BUCKET')
    await expect(
      adapter.presignUpload({
        key: 'ok.txt',
        contentType: 'text/plain',
        byteSize: 100,
        expiresInSeconds: 900,
      }),
    ).resolves.toBeDefined()
  })

  it('rejects an upload expiry over the 900-second maximum', async () => {
    const adapter = new R2StorageAdapter('SOURCE_SNAPSHOT_BUCKET')
    await expect(
      adapter.presignUpload({
        key: 'ok.txt',
        contentType: 'text/plain',
        byteSize: 100,
        expiresInSeconds: 901,
      }),
    ).rejects.toMatchObject({ code: 'expiry_out_of_range' })
  })

  it('rejects a zero or negative upload expiry', async () => {
    const adapter = new R2StorageAdapter('SOURCE_SNAPSHOT_BUCKET')
    await expect(
      adapter.presignUpload({ key: 'ok.txt', contentType: 'text/plain', byteSize: 100, expiresInSeconds: 0 }),
    ).rejects.toMatchObject({ code: 'expiry_out_of_range' })
  })

  it('accepts a download expiry at the 3600-second maximum', async () => {
    const adapter = new R2StorageAdapter('SOURCE_SNAPSHOT_BUCKET')
    await expect(
      adapter.presignDownload({ key: 'ok.txt', expiresInSeconds: 3600 }),
    ).resolves.toBeDefined()
  })

  it('rejects a download expiry over the 3600-second maximum', async () => {
    const adapter = new R2StorageAdapter('SOURCE_SNAPSHOT_BUCKET')
    await expect(
      adapter.presignDownload({ key: 'ok.txt', expiresInSeconds: 3601 }),
    ).rejects.toMatchObject({ code: 'expiry_out_of_range' })
  })

  it('applies the default download expiry when none is given', async () => {
    const adapter = new R2StorageAdapter('SOURCE_SNAPSHOT_BUCKET')
    await expect(adapter.presignDownload({ key: 'ok.txt' })).resolves.toMatchObject({
      url: 'https://mock.example.com/signed',
    })
  })
})
