/**
 * Cloudflare R2 implementation of StorageAdapter, over the S3-compatible API.
 *
 * Buckets are treated as private by default: this file never sets a public
 * ACL and never constructs a public URL. All reads leave this module only
 * through a short-lived presigned GET URL. This matters because the object
 * IS the evidence backing a public claim (IMPLEMENTATION-AMENDMENT-2026-08-05.md,
 * SPEC.md rev 2.1) — an accidentally public bucket would let the underlying
 * snapshot be tampered with or scraped outside the audit trail.
 */
import { createHash } from 'node:crypto'
import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import {
  presignDownloadInputSchema,
  presignUploadInputSchema,
  putObjectInputSchema,
  StorageError,
  type GetObjectResult,
  type HeadObjectResult,
  type PresignDownloadInput,
  type PresignDownloadResult,
  type PresignUploadInput,
  type PresignUploadResult,
  type PutObjectInput,
  type PutObjectResult,
  type StorageAdapter,
} from './types'

/**
 * Upload URLs default to 5 minutes and may never exceed 15 minutes: an
 * evidence-capture upload is a single short-lived browser/worker action, and
 * a long-lived signed PUT URL is a standing credential that could be reused
 * or leaked. Download URLs default to 5 minutes and cap at 1 hour, since a
 * reader may need to view a snapshot for longer than an upload takes but
 * still should not get a permanent public link.
 */
const UPLOAD_DEFAULT_EXPIRY_SECONDS = 300
const UPLOAD_MAX_EXPIRY_SECONDS = 900
const DOWNLOAD_DEFAULT_EXPIRY_SECONDS = 300
const DOWNLOAD_MAX_EXPIRY_SECONDS = 3600

/**
 * Rejects absolute paths, `..` traversal, backslashes, control characters,
 * leading slashes, and overlong keys. Exported so it is independently
 * unit-testable without constructing a full adapter.
 */
export function validateObjectKey(key: string): void {
  if (key.length === 0) {
    throw new StorageError('invalid_key', 'Object key must not be empty.')
  }
  if (key.length > 1024) {
    throw new StorageError('invalid_key', 'Object key must not exceed 1024 characters.')
  }
  if (key.startsWith('/')) {
    throw new StorageError('invalid_key', 'Object key must not start with a leading slash.')
  }
  if (key.includes('\\')) {
    throw new StorageError('invalid_key', 'Object key must not contain a backslash.')
  }
  if (/^[a-zA-Z]:/.test(key)) {
    throw new StorageError('invalid_key', 'Object key must not look like a Windows absolute path.')
  }
  const segments = key.split('/')
  if (segments.some((segment) => segment === '..')) {
    throw new StorageError('invalid_key', 'Object key must not contain a ".." path traversal segment.')
  }
  if (/[\x00-\x1f\x7f]/.test(key)) {
    throw new StorageError('invalid_key', 'Object key must not contain control characters.')
  }
}

/** Hex digest as stated by the caller -> base64, the encoding S3's ChecksumSHA256 header expects. */
export function hexToBase64(hex: string): string {
  return Buffer.from(hex, 'hex').toString('base64')
}

function sha256HexOf(body: Uint8Array | Buffer): string {
  return createHash('sha256').update(body).digest('hex')
}

function clampUploadExpiry(expiresInSeconds: number | undefined): number {
  const value = expiresInSeconds ?? UPLOAD_DEFAULT_EXPIRY_SECONDS
  if (value <= 0 || value > UPLOAD_MAX_EXPIRY_SECONDS) {
    throw new StorageError(
      'expiry_out_of_range',
      `presignUpload expiresInSeconds must be between 1 and ${UPLOAD_MAX_EXPIRY_SECONDS}, got ${value}.`,
    )
  }
  return value
}

function clampDownloadExpiry(expiresInSeconds: number | undefined): number {
  const value = expiresInSeconds ?? DOWNLOAD_DEFAULT_EXPIRY_SECONDS
  if (value <= 0 || value > DOWNLOAD_MAX_EXPIRY_SECONDS) {
    throw new StorageError(
      'expiry_out_of_range',
      `presignDownload expiresInSeconds must be between 1 and ${DOWNLOAD_MAX_EXPIRY_SECONDS}, got ${value}.`,
    )
  }
  return value
}

export interface R2Config {
  accountId: string
  endpoint: string
  accessKeyId: string
  secretAccessKey: string
  region: string
  bucket: string
}

/**
 * Reads R2 config from the env vars already declared in .env.example.
 * Deliberately NOT called at module import time — the production build must
 * succeed without R2 credentials present, so config is read (and can fail)
 * only when a storage operation is actually invoked.
 */
export function readR2ConfigFromEnv(bucketEnvVar: string): R2Config {
  const accountId = process.env.R2_ACCOUNT_ID
  const endpoint = process.env.R2_ENDPOINT
  const accessKeyId = process.env.R2_ACCESS_KEY_ID
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY
  const region = process.env.R2_REGION ?? 'auto'
  const bucket = process.env[bucketEnvVar]

  const missing: string[] = []
  if (!accountId) missing.push('R2_ACCOUNT_ID')
  if (!endpoint) missing.push('R2_ENDPOINT')
  if (!accessKeyId) missing.push('R2_ACCESS_KEY_ID')
  if (!secretAccessKey) missing.push('R2_SECRET_ACCESS_KEY')
  if (!bucket) missing.push(bucketEnvVar)

  if (missing.length > 0) {
    throw new StorageError(
      'not_configured',
      `R2 storage is not configured: missing env var(s) ${missing.join(', ')}.`,
    )
  }

  return {
    accountId: accountId as string,
    endpoint: endpoint as string,
    accessKeyId: accessKeyId as string,
    secretAccessKey: secretAccessKey as string,
    region,
    bucket: bucket as string,
  }
}

export class R2StorageAdapter implements StorageAdapter {
  private readonly bucketEnvVar: string
  private client: S3Client | undefined
  private config: R2Config | undefined

  constructor(bucketEnvVar: string) {
    this.bucketEnvVar = bucketEnvVar
  }

  /** Lazily resolves config + client. Throws `not_configured` at call time, never at import time. */
  private resolve(): { client: S3Client; config: R2Config } {
    if (!this.client || !this.config) {
      const config = readR2ConfigFromEnv(this.bucketEnvVar)
      this.config = config
      this.client = new S3Client({
        region: config.region,
        endpoint: config.endpoint,
        credentials: {
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey,
        },
        // WHEN_REQUIRED, not the SDK's WHEN_SUPPORTED default, because of what
        // the default does to a presigned URL. `getSignedUrl` serialises a
        // command whose Body is undefined, so the default computes CRC32 of
        // zero bytes and hoists it into the query string as
        // `x-amz-checksum-crc32=AAAAAA==`. The browser then PUTs the real file,
        // whose CRC32 is something else, and an S3-compatible endpoint rejects
        // it. Verified locally against this exact SDK version with dummy
        // credentials; `tests/unit/storage-presign-real.test.ts` pins it.
        //
        // Nothing is lost: `putObject` states `ChecksumSHA256` explicitly, and
        // WHEN_REQUIRED still sends a checksum wherever the protocol demands one.
        requestChecksumCalculation: 'WHEN_REQUIRED',
      })
    }
    return { client: this.client, config: this.config }
  }

  async putObject(rawInput: PutObjectInput): Promise<PutObjectResult> {
    const input = putObjectInputSchema.parse(rawInput)
    validateObjectKey(input.key)
    const { client, config } = this.resolve()

    // Never trust the caller's stated digest: recompute it locally and
    // reject any mismatch before the object ever reaches R2.
    const actualHex = sha256HexOf(input.body)
    if (actualHex.toLowerCase() !== input.sha256.toLowerCase()) {
      throw new StorageError(
        'checksum_mismatch',
        `Body sha256 (${actualHex}) does not match caller-stated sha256 (${input.sha256}).`,
      )
    }

    const bodyBuffer = Buffer.isBuffer(input.body) ? input.body : Buffer.from(input.body)

    try {
      await client.send(
        new PutObjectCommand({
          Bucket: config.bucket,
          Key: input.key,
          Body: bodyBuffer,
          ContentType: input.contentType,
          // S3-compatible checksum header verifies the upload in transit;
          // it takes base64, so convert from the caller's hex digest.
          ChecksumSHA256: hexToBase64(actualHex),
          Metadata: {
            sha256: actualHex,
            ...input.metadata,
          },
        }),
      )
    } catch (error) {
      throw wrapUpstreamError(error, 'putObject failed')
    }

    return { key: input.key, sha256: actualHex, byteSize: bodyBuffer.byteLength }
  }

  async getObject(key: string): Promise<GetObjectResult> {
    validateObjectKey(key)
    const { client, config } = this.resolve()

    let response
    try {
      response = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }))
    } catch (error) {
      throw wrapUpstreamError(error, 'getObject failed')
    }

    if (!response.Body) {
      throw new StorageError('not_found', `Object not found: ${key}`)
    }
    const body = await response.Body.transformToByteArray()
    return {
      body,
      contentType: response.ContentType ?? 'application/octet-stream',
      byteSize: response.ContentLength ?? body.byteLength,
    }
  }

  async headObject(key: string): Promise<HeadObjectResult> {
    validateObjectKey(key)
    const { client, config } = this.resolve()

    try {
      const response = await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: key }))
      return {
        exists: true,
        byteSize: response.ContentLength,
        sha256: response.Metadata?.['sha256'],
        contentType: response.ContentType,
      }
    } catch (error) {
      if (isNotFoundError(error)) {
        return { exists: false }
      }
      throw wrapUpstreamError(error, 'headObject failed')
    }
  }

  async presignUpload(rawInput: PresignUploadInput): Promise<PresignUploadResult> {
    const input = presignUploadInputSchema.parse(rawInput)
    validateObjectKey(input.key)
    const expiresInSeconds = clampUploadExpiry(input.expiresInSeconds)
    const { client, config } = this.resolve()

    // What is actually signed, stated exactly: `ContentLength` only.
    //
    // `@aws-sdk/s3-request-presigner` adds `content-type` to its unsignable
    // headers unconditionally, so the generated URL's X-Amz-SignedHeaders is
    // `content-length;host` and the media type never enters the signature.
    // Verified locally with this SDK version; pinned by
    // `tests/unit/storage-presign-real.test.ts`. `ContentType` is still passed
    // so the object is stored under the right type when the browser sends the
    // header — but it is a request preference, NOT a constraint on the URL, and
    // no caller may treat it as one. The media type is enforced where it can be
    // enforced: `finalizeReportUpload` re-reads the stored object's type and
    // refuses anything that is not exactly what was reserved.
    //
    // The size claim does hold: content-length is signed, so the URL is only
    // valid for a PUT of exactly `byteSize` bytes.
    const command = new PutObjectCommand({
      Bucket: config.bucket,
      Key: input.key,
      ContentType: input.contentType,
      ContentLength: input.byteSize,
    })

    let url: string
    try {
      url = await getSignedUrl(client, command, { expiresIn: expiresInSeconds })
    } catch (error) {
      throw wrapUpstreamError(error, 'presignUpload failed')
    }

    return {
      url,
      expiresAt: new Date(Date.now() + expiresInSeconds * 1000),
      requiredHeaders: {
        'Content-Type': input.contentType,
        'Content-Length': String(input.byteSize),
      },
    }
  }

  async presignDownload(rawInput: PresignDownloadInput): Promise<PresignDownloadResult> {
    const input = presignDownloadInputSchema.parse(rawInput)
    validateObjectKey(input.key)
    const expiresInSeconds = clampDownloadExpiry(input.expiresInSeconds)
    const { client, config } = this.resolve()

    const command = new GetObjectCommand({ Bucket: config.bucket, Key: input.key })

    let url: string
    try {
      url = await getSignedUrl(client, command, { expiresIn: expiresInSeconds })
    } catch (error) {
      throw wrapUpstreamError(error, 'presignDownload failed')
    }

    return { url, expiresAt: new Date(Date.now() + expiresInSeconds * 1000) }
  }
}

function isNotFoundError(error: unknown): boolean {
  if (error instanceof S3ServiceException) {
    return error.name === 'NotFound' || error.$metadata?.httpStatusCode === 404
  }
  return false
}

function wrapUpstreamError(error: unknown, message: string): StorageError {
  if (error instanceof StorageError) {
    return error
  }
  return new StorageError('upstream_error', message, { cause: error })
}
