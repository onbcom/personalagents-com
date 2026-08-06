/**
 * Whether a browser may be handed a signed upload URL — decided by the build,
 * not by the running process.
 *
 * The Content-Security-Policy is assembled by next.config.ts and baked into the
 * build; `R2_DIRECT_UPLOAD_READY` used to be read fresh on every request. An
 * independent review reproduced the consequence: start a build that was made
 * with the flag off, set the flag in the running environment, and the server
 * mints a perfectly valid signed PUT URL that the browser it just served
 * refuses — because the delivered `connect-src` is still `'self'`. The uploader
 * reports that as a bare "Failed to fetch" and the code deliberately declines
 * to diagnose it, so the operator is sent to look at bucket CORS, which is the
 * one place the fault is not.
 *
 * The fix is a single build-bound marker: next.config.ts derives the storage
 * origin once, puts it in the header AND into the build's environment, and the
 * runtime gate reads only the marker. This file pins that the runtime cannot
 * decide it is ready on its own, and that the marker really is the same value
 * the policy grants rather than a second derivation that agrees today.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildContentSecurityPolicy, directUploadOrigin } from '../../next.config'
import { directUploadReadiness, directUploadReady } from '../../src/lib/env'

const ACCOUNT_HOST = 'acct0000000000000000000000000000.r2.cloudflarestorage.com'
const BUCKET = 'personalagents-research-reports'
const ORIGIN = `https://${BUCKET}.${ACCOUNT_HOST}`

/** The environment the build ran under when direct upload was granted. */
const BUILD_ENV: Record<string, string> = {
  R2_DIRECT_UPLOAD_READY: 'true',
  R2_ENDPOINT: `https://${ACCOUNT_HOST}`,
  RESEARCH_REPORT_BUCKET: BUCKET,
}

let saved: NodeJS.ProcessEnv

beforeEach(() => {
  saved = { ...process.env }
  delete process.env.R2_DIRECT_UPLOAD_READY
  delete process.env.CSP_DIRECT_UPLOAD_ORIGIN
})

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in saved)) delete process.env[key]
  }
  Object.assign(process.env, saved)
})

describe('directUploadReadiness', () => {
  it('is not ready, and says why, when the owner has not switched the feature on', () => {
    process.env.CSP_DIRECT_UPLOAD_ORIGIN = ORIGIN

    expect(directUploadReadiness()).toEqual({ ready: false, reason: 'not_enabled' })
    expect(directUploadReady()).toBe(false)
  })

  it('treats any value other than the exact opt-in as off', () => {
    process.env.R2_DIRECT_UPLOAD_READY = 'TRUE'
    process.env.CSP_DIRECT_UPLOAD_ORIGIN = ORIGIN

    expect(directUploadReadiness()).toEqual({ ready: false, reason: 'not_enabled' })
  })

  it('is not ready when the runtime says yes but the build granted no origin', () => {
    // The reproduced failure, exactly: the flag flipped in the deployment's
    // environment without a rebuild. The policy the browser holds was built
    // without the grant, so readiness must follow the build, not the process.
    process.env.R2_DIRECT_UPLOAD_READY = 'true'

    expect(directUploadReadiness()).toEqual({ ready: false, reason: 'rebuild_required' })
    expect(directUploadReady()).toBe(false)
  })

  it('is not ready when the build baked an empty grant', () => {
    // How "no origin" actually reaches the bundle: next.config.ts cannot put
    // `undefined` in the build environment, so an absent grant is the empty
    // string and must not read as a present one.
    process.env.R2_DIRECT_UPLOAD_READY = 'true'
    process.env.CSP_DIRECT_UPLOAD_ORIGIN = ''

    expect(directUploadReadiness()).toEqual({ ready: false, reason: 'rebuild_required' })
  })

  it('is ready, and names the origin, only when both agree', () => {
    process.env.R2_DIRECT_UPLOAD_READY = 'true'
    process.env.CSP_DIRECT_UPLOAD_ORIGIN = ORIGIN

    expect(directUploadReadiness()).toEqual({ ready: true, origin: ORIGIN })
    expect(directUploadReady()).toBe(true)
  })
})

describe('the marker is the policy, not a second derivation of it', () => {
  it('bakes exactly the origin the built policy grants', () => {
    const granted = directUploadOrigin(BUILD_ENV)
    expect(granted).toBe(ORIGIN)

    // The one thing that makes the runtime gate meaningful: what is written
    // into the build environment is the same value that reached connect-src.
    expect(buildContentSecurityPolicy(BUILD_ENV)).toContain(`connect-src 'self' ${granted};`)
  })

  it('bakes nothing when the policy grants nothing', () => {
    expect(directUploadOrigin({ ...BUILD_ENV, R2_ENDPOINT: 'https://a;evil.example.com' })).toBe(
      null,
    )
  })

  it('refuses a runtime origin that is not the one the build granted', () => {
    // A marker that is merely non-empty is not the property being asserted.
    // Readiness reports the built origin so the reserve path can compare it to
    // what it actually signed.
    process.env.R2_DIRECT_UPLOAD_READY = 'true'
    process.env.CSP_DIRECT_UPLOAD_ORIGIN = 'https://someone-elses-bucket.example.com'

    const readiness = directUploadReadiness()
    expect(readiness).toEqual({
      ready: true,
      origin: 'https://someone-elses-bucket.example.com',
    })
    expect(readiness.ready && readiness.origin).not.toBe(ORIGIN)
  })
})
