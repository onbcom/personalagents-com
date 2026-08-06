import createMDX from '@next/mdx'
import type { NextConfig } from 'next'

type Env = Record<string, string | undefined>

/**
 * R2 bucket names, as a host label. Bounded to what can legally appear on the
 * left of the endpoint host, which is also what makes it safe to interpolate:
 * no whitespace, no `;`, no CR/LF, so a mistyped or hostile environment value
 * cannot open a second directive or a second header.
 */
const R2_BUCKET_LABEL = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/

/**
 * The one cross-origin request a browser ever makes on behalf of this
 * application: the direct-to-private-storage `PUT` in
 * src/app/admin/research/new/direct-upload.tsx.
 *
 * It is a signed URL, so the origin is not a constant — it is
 * `https://<bucket>.<account>.r2.cloudflarestorage.com`, because the AWS SDK
 * addresses R2 virtual-hosted style (pinned by
 * tests/unit/content-security-policy.test.ts, which signs one for real and
 * compares). Allowing only the account host would be the wrong permission.
 *
 * Derived, and fail-closed at every step. The gate is the same
 * `R2_DIRECT_UPLOAD_READY` opt-in that `directUploadReady()` in src/lib/env.ts
 * uses to decide whether a signed URL may be minted at all: when no upload can
 * be handed to a browser, the browser is granted no origin to send it to. A
 * missing, non-https, unparseable, or non-conforming value yields null rather
 * than a widened policy — a blocked upload with a console error is a better
 * failure than a policy that quietly permits more than it should.
 *
 * Read at build time, which is when Next bakes `headers()` into the build. A
 * deployment that turns the flag on must rebuild, which is the same rule the
 * rest of this file already lives under.
 */
function directUploadOrigin(env: Env): string | null {
  if (env.R2_DIRECT_UPLOAD_READY !== 'true') return null

  const endpoint = env.R2_ENDPOINT
  const bucket = env.RESEARCH_REPORT_BUCKET
  if (!endpoint || !bucket) return null
  if (!R2_BUCKET_LABEL.test(bucket)) return null

  let host: string
  try {
    const url = new URL(endpoint)
    if (url.protocol !== 'https:') return null
    host = url.host
  } catch {
    return null
  }

  return `https://${bucket}.${host}`
}

/**
 * The Content-Security-Policy, derived from what this application actually
 * loads rather than from a template.
 *
 * Every directive is stated, and everything the application does not use is
 * `'none'` rather than left to inherit — the point is that adding a new kind of
 * resource has to be a deliberate edit here, not something that starts working
 * because `default-src` was permissive enough.
 *
 * Sources, and why each is exactly this wide:
 *
 *   script-src   `'self' 'unsafe-inline'`. React Server Components stream their
 *                payload as inline `<script>` elements whose content differs per
 *                page and per render, so neither a hash nor a static header can
 *                enumerate them. The honest statement of what this buys: it
 *                stops off-origin script and `eval`, and it does NOT stop an
 *                injected inline `<script>`. Removing the concession needs a
 *                per-request nonce, which needs middleware — a different change
 *                from this one, and a real one to make later.
 *   script-src-attr `'none'`. Narrows the above where it can be narrowed:
 *                injected `onerror=`/`onclick=` handlers stay blocked. The build
 *                emits no inline handler attributes.
 *   style-src    `'self' 'unsafe-inline'`. Tailwind ships as a stylesheet, but
 *                Next's own error pages carry an inline `<style>` block and
 *                inline `style=` attributes, and a 404 that renders unstyled is
 *                a regression.
 *   img-src      `'self'`. The site has no remote images and no `data:` images —
 *                only the favicons.
 *   font-src     `'self'`. `next/font/google` self-hosts at build time; nothing
 *                is fetched from Google at runtime.
 *   connect-src  `'self'` plus the storage origin above, when it exists.
 *   form-action  `'self'` plus Google. Sign-in normally leaves via
 *                `window.location`, which no directive governs, but Auth.js also
 *                has a form-POST path whose 302 to Google some browsers check
 *                against this directive. Listing the exact endpoint keeps a CSP
 *                change from being able to break operator sign-in.
 *   frame-ancestors `'none'` restates X-Frame-Options for browsers that prefer
 *                CSP, and frame-src/object-src/media-src/worker-src/manifest-src
 *                are `'none'` because the application uses none of them.
 *
 * Emailit, VoiceGenie, and the database are absent on purpose: those calls are
 * made by the server, never by a browser, so they are not CSP surface.
 *
 * Not duplicated into netlify.toml alongside the other headers: this value is
 * derived at build and a hand-copied second policy would drift from it. The
 * headers that are re-declared there are fixed literals; documents — the only
 * responses a CSP acts on — are served through the Next runtime.
 */
export function buildContentSecurityPolicy(env: Env = process.env): string {
  const connectSources = ["'self'"]
  const uploadOrigin = directUploadOrigin(env)
  if (uploadOrigin) connectSources.push(uploadOrigin)

  const directives: [string, string][] = [
    ['default-src', "'self'"],
    ['base-uri', "'none'"],
    ['object-src', "'none'"],
    ['frame-ancestors', "'none'"],
    ['frame-src', "'none'"],
    ['form-action', "'self' https://accounts.google.com"],
    ['script-src', "'self' 'unsafe-inline'"],
    ['script-src-attr', "'none'"],
    ['style-src', "'self' 'unsafe-inline'"],
    ['img-src', "'self'"],
    ['font-src', "'self'"],
    ['connect-src', connectSources.join(' ')],
    ['media-src', "'none'"],
    ['worker-src', "'none'"],
    ['manifest-src', "'none'"],
  ]

  return [
    ...directives.map(([name, value]) => `${name} ${value}`),
    'upgrade-insecure-requests',
  ].join('; ')
}

/**
 * Security headers. Applied to application routes; note that on some CDNs
 * static assets bypass the server layer, so asset-level headers are also set
 * in netlify.toml.
 */
export function securityHeaders(env: Env = process.env): { key: string; value: string }[] {
  return [
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'X-Frame-Options', value: 'DENY' },
    { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
    { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()' },
    {
      key: 'Strict-Transport-Security',
      value: 'max-age=63072000; includeSubDomains; preload',
    },
    { key: 'Content-Security-Policy', value: buildContentSecurityPolicy(env) },
  ]
}

const nextConfig: NextConfig = {
  // The frozen URL contract (contracts/url-contract.json) canonicalises every
  // indexed URL to its trailing-slash form. Next redirects the bare form,
  // which preserves the URL while fixing the duplicate-content defect the
  // Phase 0 audit found.
  trailingSlash: true,

  reactStrictMode: true,

  pageExtensions: ['ts', 'tsx', 'md', 'mdx'],

  // Next 16 no longer accepts an `eslint` key here; lint is a separate,
  // non-skippable CI gate (`pnpm lint`).

  typescript: {
    // Never allow a build to succeed with type errors.
    ignoreBuildErrors: false,
  },

  poweredByHeader: false,

  async headers() {
    return [{ source: '/:path*', headers: securityHeaders() }]
  },
}

const withMDX = createMDX({
  extension: /\.mdx?$/,
})

export default withMDX(nextConfig)
