/**
 * Provider-agnostic object storage contract.
 *
 * The stored object IS the evidence for every public claim this site
 * publishes (see IMPLEMENTATION-AMENDMENT-2026-08-05.md and SPEC.md rev
 * 2.1's "no unsupported public statement, ever" principle), so this
 * interface is deliberately narrow: put/get/head/presign, nothing that
 * implies mutability, public visibility, or bulk deletion. Any concrete
 * provider (R2 today, something else later) must implement this exact
 * shape so callers never depend on provider-specific behavior.
 */
import { z } from 'zod'

/** Machine-readable error codes callers can branch on without string matching. */
export type StorageErrorCode =
  | 'not_configured'
  | 'invalid_key'
  | 'invalid_input'
  | 'checksum_mismatch'
  | 'not_found'
  | 'expiry_out_of_range'
  | 'upstream_error'

export class StorageError extends Error {
  readonly code: StorageErrorCode
  override readonly cause?: unknown

  constructor(code: StorageErrorCode, message: string, options?: { cause?: unknown }) {
    super(message)
    this.name = 'StorageError'
    this.code = code
    this.cause = options?.cause
  }
}

/** Non-empty, printable-ASCII-safe object key. Provider implementations apply stricter traversal checks. */
const keySchema = z.string().min(1).max(1024)

const metadataSchema = z.record(z.string(), z.string()).optional()

export const putObjectInputSchema = z.object({
  key: keySchema,
  body: z.union([z.instanceof(Uint8Array), z.instanceof(Buffer)]),
  contentType: z.string().min(1),
  /** Hex-encoded SHA-256 of `body`, stated by the caller. The adapter must verify, never trust, this value. */
  sha256: z.string().regex(/^[0-9a-f]{64}$/i),
  metadata: metadataSchema,
})
export type PutObjectInput = z.infer<typeof putObjectInputSchema>

export interface PutObjectResult {
  key: string
  sha256: string
  byteSize: number
}

export interface GetObjectResult {
  body: Uint8Array
  contentType: string
  byteSize: number
}

export interface HeadObjectResult {
  exists: boolean
  byteSize?: number
  sha256?: string
  contentType?: string
}

export const presignUploadInputSchema = z.object({
  key: keySchema,
  contentType: z.string().min(1),
  byteSize: z.number().int().positive(),
  // Range (>0, <= provider max) is enforced by the adapter as an
  // `expiry_out_of_range` StorageError, not here, so out-of-range values
  // produce one consistent, machine-readable error code instead of a Zod
  // validation error.
  expiresInSeconds: z.number().int().optional(),
})
export type PresignUploadInput = z.infer<typeof presignUploadInputSchema>

export interface PresignUploadResult {
  url: string
  expiresAt: Date
  requiredHeaders: Record<string, string>
}

export const presignDownloadInputSchema = z.object({
  key: keySchema,
  expiresInSeconds: z.number().int().optional(),
})
export type PresignDownloadInput = z.infer<typeof presignDownloadInputSchema>

export interface PresignDownloadResult {
  url: string
  expiresAt: Date
}

/**
 * Provider-agnostic object storage adapter.
 *
 * Implementations MUST treat every bucket as private by default: no public
 * ACLs, no unsigned public URLs. Reads leave the adapter only via a
 * short-lived presigned URL.
 */
export interface StorageAdapter {
  putObject(input: PutObjectInput): Promise<PutObjectResult>
  getObject(key: string): Promise<GetObjectResult>
  headObject(key: string): Promise<HeadObjectResult>
  presignUpload(input: PresignUploadInput): Promise<PresignUploadResult>
  presignDownload(input: PresignDownloadInput): Promise<PresignDownloadResult>
}
