/**
 * Public entry point for object storage. Callers should depend on
 * `StorageAdapter` and `getStorage()`, never import `./r2` directly, so the
 * provider stays swappable.
 */
export {
  StorageError,
  putObjectInputSchema,
  presignUploadInputSchema,
  presignDownloadInputSchema,
  type StorageAdapter,
  type StorageErrorCode,
  type PutObjectInput,
  type PutObjectResult,
  type GetObjectResult,
  type HeadObjectResult,
  type PresignUploadInput,
  type PresignUploadResult,
  type PresignDownloadInput,
  type PresignDownloadResult,
} from './types'

import { R2StorageAdapter } from './r2'
import type { StorageAdapter } from './types'

let memoizedAdapter: StorageAdapter | undefined

/**
 * Returns the shared storage adapter, constructing it on first use.
 *
 * Backed by `SOURCE_SNAPSHOT_BUCKET` — the bucket holding the captured
 * source-page snapshots that ARE the evidence for every public claim this
 * site publishes (see IMPLEMENTATION-AMENDMENT-2026-08-05.md). Construction
 * is deferred to first call, not import time, so builds without R2
 * credentials still succeed; a missing/invalid configuration surfaces as a
 * `StorageError` with code `not_configured` the first time a caller actually
 * needs storage.
 */
export function getStorage(): StorageAdapter {
  if (!memoizedAdapter) {
    memoizedAdapter = new R2StorageAdapter('SOURCE_SNAPSHOT_BUCKET')
  }
  return memoizedAdapter
}
