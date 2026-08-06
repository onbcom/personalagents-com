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
 * The endpoint host, held to the same standard as the bucket label.
 *
 * `new URL()` is a parser, not a validator, and it is not nearly strict enough
 * to be the only thing standing between an environment variable and a response
 * header. It admits `;` and `,` inside a hostname, decodes `%3B` into a literal
 * `;`, accepts a trailing dot, an empty label and a hyphen-terminated label,
 * and quietly discards credentials and paths rather than refusing them. A `;`
 * in the host opens a second directive; a `,` splits the header into a second
 * policy. Neither can widen this policy — every fetch directive is already
 * stated earlier, and CSP keeps the first occurrence — but both are ways an
 * environment value gets to write header syntax, which is exactly what the
 * bucket regex exists to prevent, so the endpoint is checked the same way.
 *
 * Anchored, lower-case, dotted, and made of nothing but `[a-z0-9-]`: no
 * whitespace, no `;`, no `,`, no `%`, no `:`, no `/`, no CR/LF. Punycode
 * (`xn--…`) and the real Cloudflare form (`<account>.r2.cloudflarestorage.com`)
 * both satisfy it; a bare `localhost` and an IPv6 literal do not, and neither
 * is an R2 endpoint.
 */
const R2_ENDPOINT_HOST =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

/**
 * A port that something could actually be listening on.
 *
 * URL normalisation already strips the https default and rejects anything above
 * 65535, so in practice this catches `:0` and restates the rest — which is the
 * point: the value is about to be concatenated into a header, and "the parser
 * would have caught it" is the assumption this whole function exists to stop
 * relying on.
 */
const R2_ENDPOINT_PORT = /^[1-9][0-9]{0,4}$/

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
 * rest of this file already lives under — and, since an independent review
 * demonstrated that a runtime flip silently violates it, that rule is now
 * enforced rather than documented: the value this returns is also published to
 * the build as `CSP_DIRECT_UPLOAD_ORIGIN` (see `nextConfig.env` below), and
 * `directUploadReadiness()` in src/lib/env.ts refuses to sign anything when the
 * marker is absent. One derivation, in this function, consumed in two places.
 */
export function directUploadOrigin(env: Env): string | null {
  if (env.R2_DIRECT_UPLOAD_READY !== 'true') return null

  const endpoint = env.R2_ENDPOINT
  const bucket = env.RESEARCH_REPORT_BUCKET
  if (!endpoint || !bucket) return null
  if (!R2_BUCKET_LABEL.test(bucket)) return null

  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    return null
  }

  if (url.protocol !== 'https:') return null
  // Credentials in a storage endpoint are a misconfiguration, and `new URL()`
  // drops them silently — so a policy built from one would be built from a
  // value the deployer did not think they had written.
  if (url.username !== '' || url.password !== '') return null
  // An R2 endpoint is an origin. A path, query or fragment means the variable
  // holds something else (a bucket URL, a pasted console link, a backslash that
  // parsed into a path), and guessing which part of it was meant is not this
  // function's job.
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return null
  if (!R2_ENDPOINT_HOST.test(url.hostname)) return null
  if (url.port !== '' && !R2_ENDPOINT_PORT.test(url.port)) return null

  return `https://${bucket}.${url.host}`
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

  // The storage grant, published to the build so the server cannot disagree
  // with the header it ships. Next inlines these at build time, so the value a
  // running server sees is the one this build derived — setting
  // CSP_DIRECT_UPLOAD_ORIGIN in a deployment's environment does nothing, which
  // is the entire point. Empty string, not `undefined`: an absent grant has to
  // be representable, and `directUploadReadiness()` treats empty as absent.
  // Not a secret — it is already stated in a public response header.
  env: {
    CSP_DIRECT_UPLOAD_ORIGIN: directUploadOrigin(process.env) ?? '',
  },

  async headers() {
    return [{ source: '/:path*', headers: securityHeaders() }]
  },
}

const withMDX = createMDX({
  extension: /\.mdx?$/,
})

export default withMDX(nextConfig)
