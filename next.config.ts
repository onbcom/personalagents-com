import createMDX from '@next/mdx'
import type { NextConfig } from 'next'

/**
 * Security headers. Applied to application routes; note that on some CDNs
 * static assets bypass the server layer, so asset-level headers are also set
 * in netlify.toml.
 */
const securityHeaders = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()' },
  {
    key: 'Strict-Transport-Security',
    value: 'max-age=63072000; includeSubDomains; preload',
  },
]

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
    return [{ source: '/:path*', headers: securityHeaders }]
  },
}

const withMDX = createMDX({
  extension: /\.mdx?$/,
})

export default withMDX(nextConfig)
