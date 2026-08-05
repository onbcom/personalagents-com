/**
 * Canonical JSON and payload digests.
 *
 * A result payload is hashed so that what is stored can later be proven to be
 * exactly what was validated. `JSON.stringify` alone is not enough: two
 * semantically identical objects with different key insertion order produce
 * different bytes and therefore different digests. Canonicalising first makes
 * the digest a property of the DATA rather than of how it happened to be built.
 */
import { createHash } from 'node:crypto'

/**
 * Serialises a JSON value with object keys sorted at every depth.
 *
 * Arrays keep their order — order is meaningful in an array and rearranging it
 * would change the data, not just its encoding.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value))
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue)

  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      // undefined is not representable in JSON; dropping it here keeps the
      // digest stable whether a key was absent or explicitly undefined.
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

    const out: Record<string, unknown> = {}
    for (const [key, v] of entries) out[key] = sortValue(v)
    return out
  }

  return value
}

/** SHA-256 of the canonical encoding, lower-case hex. */
export function payloadDigest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')
}
