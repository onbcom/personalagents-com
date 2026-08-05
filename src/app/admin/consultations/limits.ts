/**
 * Bounds for the manual consultation import.
 *
 * Separate from ./actions.ts because that file is a `'use server'` module, and
 * every export of one must be an async function — a plain constant exported
 * from it is a build error, not a style preference.
 */

/**
 * A generous ceiling for a call payload with a full transcript, and a firm one:
 * checked before `JSON.parse`, so a hostile paste cannot turn the import into a
 * memory-exhaustion lever.
 */
export const MAX_IMPORT_BYTES = 256 * 1024
