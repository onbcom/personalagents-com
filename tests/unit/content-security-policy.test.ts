/**
 * The Content-Security-Policy this application actually sends.
 *
 * A CSP is only worth the exact string it ships. Every other security header in
 * next.config.ts is a fixed literal that review can read; this one is assembled,
 * and one of its sources is derived from the environment — so the two ways it
 * can silently stop being a control are a directive quietly widening and an
 * environment value reaching the header without being checked. Both are asserted
 * here against the complete header text rather than against "contains".
 *
 * The R2 source is cross-checked against a URL that `presignUpload` really signs
 * (local HMAC, no network), because the only thing that makes that source
 * correct is that it equals the origin the browser is actually sent to.
 */
import { describe, expect, it } from 'vitest'
import { buildContentSecurityPolicy, securityHeaders } from '../../next.config'
import { R2StorageAdapter } from '../../src/lib/storage/r2'

/**
 * The complete policy, written out. This is deliberately a literal and not a
 * re-derivation: a test that rebuilds the string the way the source does would
 * pass for any string the source produces.
 */
const BASELINE =
  "default-src 'self'; " +
  "base-uri 'none'; " +
  "object-src 'none'; " +
  "frame-ancestors 'none'; " +
  "frame-src 'none'; " +
  "form-action 'self' https://accounts.google.com; " +
  "script-src 'self' 'unsafe-inline'; " +
  "script-src-attr 'none'; " +
  "style-src 'self' 'unsafe-inline'; " +
  "img-src 'self'; " +
  "font-src 'self'; " +
  "connect-src 'self'; " +
  "media-src 'none'; " +
  "worker-src 'none'; " +
  "manifest-src 'none'; " +
  'upgrade-insecure-requests'

const ACCOUNT_HOST = 'acct0000000000000000000000000000.r2.cloudflarestorage.com'
const BUCKET = 'personalagents-research-reports'

/** An environment in which the direct-to-storage upload path is fully enabled. */
const UPLOAD_ENABLED: Record<string, string | undefined> = {
  R2_DIRECT_UPLOAD_READY: 'true',
  R2_ENDPOINT: `https://${ACCOUNT_HOST}`,
  RESEARCH_REPORT_BUCKET: BUCKET,
}

const WITH_UPLOAD = BASELINE.replace(
  "connect-src 'self';",
  `connect-src 'self' https://${BUCKET}.${ACCOUNT_HOST};`,
)

/** `name -> source list`, for assertions about the policy's shape. */
function directives(policy: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const part of policy.split(';')) {
    const trimmed = part.trim()
    if (trimmed === '') continue
    const space = trimmed.indexOf(' ')
    if (space === -1) map.set(trimmed, '')
    else map.set(trimmed.slice(0, space), trimmed.slice(space + 1))
  }
  return map
}

describe('buildContentSecurityPolicy', () => {
  it('is exactly the baseline policy when no storage upload origin is configured', () => {
    expect(buildContentSecurityPolicy({})).toBe(BASELINE)
  })

  it('is exactly the baseline policy plus the bucket origin when upload is enabled', () => {
    expect(buildContentSecurityPolicy(UPLOAD_ENABLED)).toBe(WITH_UPLOAD)
  })

  it('adds the upload origin to connect-src and to nothing else', () => {
    const base = directives(buildContentSecurityPolicy({}))
    const enabled = directives(buildContentSecurityPolicy(UPLOAD_ENABLED))

    expect([...enabled.keys()]).toEqual([...base.keys()])
    for (const [name, value] of base) {
      if (name === 'connect-src') continue
      expect(enabled.get(name)).toBe(value)
    }
  })
})

describe('critical prohibitions', () => {
  const policies = [buildContentSecurityPolicy({}), buildContentSecurityPolicy(UPLOAD_ENABLED)]

  it.each(policies)('never permits a wildcard source (%#)', (policy) => {
    expect(policy).not.toContain('*')
  })

  it.each(policies)('never permits eval or inline-evaluated script APIs (%#)', (policy) => {
    expect(policy).not.toContain('unsafe-eval')
    expect(policy).not.toContain('wasm-unsafe-eval')
    expect(policy).not.toContain('unsafe-hashes')
  })

  it.each(policies)('never permits a bare scheme source (%#)', (policy) => {
    // `https://host` is a host source and is fine; `https:` on its own is every
    // host on the internet, and `data:`/`blob:` are attacker-authored content.
    for (const [name, value] of directives(policy)) {
      const sources = value.split(/\s+/).filter(Boolean)
      const bareSchemes = sources.filter((source) => /^[a-z][a-z0-9+.-]*:$/.test(source))
      expect({ [name]: bareSchemes }).toEqual({ [name]: [] })
    }
  })

  it.each(policies)('fails closed: default-src is self, not a wider fallback (%#)', (policy) => {
    expect(directives(policy).get('default-src')).toBe("'self'")
  })

  it.each(policies)('forbids plugins, framing, and base-tag rewriting (%#)', (policy) => {
    const map = directives(policy)
    expect(map.get('object-src')).toBe("'none'")
    expect(map.get('base-uri')).toBe("'none'")
    expect(map.get('frame-ancestors')).toBe("'none'")
    expect(map.get('frame-src')).toBe("'none'")
  })

  it.each(policies)('forbids inline event-handler attributes (%#)', (policy) => {
    // script-src carries 'unsafe-inline' because React Server Components ship
    // their payload in inline <script> elements. script-src-attr is what keeps
    // that concession from also covering injected onerror=/onclick= handlers.
    expect(directives(policy).get('script-src-attr')).toBe("'none'")
  })

  it.each(policies)('upgrades insecure subresource requests (%#)', (policy) => {
    expect(directives(policy).has('upgrade-insecure-requests')).toBe(true)
  })

  it.each(policies)('states every fetch directive the application uses (%#)', (policy) => {
    const map = directives(policy)
    for (const name of [
      'script-src',
      'style-src',
      'img-src',
      'font-src',
      'connect-src',
      'media-src',
      'worker-src',
      'manifest-src',
      'form-action',
    ]) {
      expect(map.has(name)).toBe(true)
    }
  })
})

describe('the storage upload origin is derived, never trusted', () => {
  const REFUSED: Record<string, Record<string, string | undefined>> = {
    'the direct-upload feature is not switched on': {
      ...UPLOAD_ENABLED,
      R2_DIRECT_UPLOAD_READY: undefined,
    },
    'the feature flag is anything other than the exact opt-in': {
      ...UPLOAD_ENABLED,
      R2_DIRECT_UPLOAD_READY: 'TRUE',
    },
    'the endpoint is absent': { ...UPLOAD_ENABLED, R2_ENDPOINT: undefined },
    'the bucket is absent': { ...UPLOAD_ENABLED, RESEARCH_REPORT_BUCKET: undefined },
    'the endpoint is not https': {
      ...UPLOAD_ENABLED,
      R2_ENDPOINT: `http://${ACCOUNT_HOST}`,
    },
    'the endpoint is not a URL': { ...UPLOAD_ENABLED, R2_ENDPOINT: 'not a url' },
    'the bucket name is not a legal host label': {
      ...UPLOAD_ENABLED,
      RESEARCH_REPORT_BUCKET: 'Not_A_Bucket',
    },
    'the bucket name would inject a directive': {
      ...UPLOAD_ENABLED,
      RESEARCH_REPORT_BUCKET: "bucket; script-src 'unsafe-eval' *",
    },
    'the bucket name would inject a header': {
      ...UPLOAD_ENABLED,
      RESEARCH_REPORT_BUCKET: 'bucket\r\nX-Injected: yes',
    },

    // The endpoint host reaches the header exactly as the bucket does, so it is
    // checked exactly as thoroughly. WHATWG URL parsing is not that check: it
    // admits ';' and ',' in a hostname, decodes '%3B' into ';', silently drops
    // credentials, and keeps a path — each of which puts something in the
    // header that the policy's author did not write.
    'the endpoint host would open a second directive': {
      ...UPLOAD_ENABLED,
      R2_ENDPOINT: 'https://acct0.example.com;default-src',
    },
    'the endpoint host smuggles a percent-encoded directive separator': {
      ...UPLOAD_ENABLED,
      R2_ENDPOINT: 'https://a%3Bfoo.example.com',
    },
    'the endpoint host would split the header into a second policy': {
      ...UPLOAD_ENABLED,
      R2_ENDPOINT: 'https://a,b.example.com',
    },
    'the endpoint carries credentials': {
      ...UPLOAD_ENABLED,
      R2_ENDPOINT: `https://user:pass@${ACCOUNT_HOST}`,
    },
    'the endpoint carries a path': {
      ...UPLOAD_ENABLED,
      R2_ENDPOINT: `https://${ACCOUNT_HOST}/bucket`,
    },
    'the endpoint carries a backslash that parses into a path': {
      ...UPLOAD_ENABLED,
      R2_ENDPOINT: `https://${ACCOUNT_HOST}\\\\evil.example.com`,
    },
    'the endpoint carries a query': {
      ...UPLOAD_ENABLED,
      R2_ENDPOINT: `https://${ACCOUNT_HOST}?x=1`,
    },
    'the endpoint carries a fragment': {
      ...UPLOAD_ENABLED,
      R2_ENDPOINT: `https://${ACCOUNT_HOST}#x`,
    },
    'the endpoint host is a bare single label': {
      ...UPLOAD_ENABLED,
      R2_ENDPOINT: 'https://localhost',
    },
    'the endpoint host is an IPv6 literal': {
      ...UPLOAD_ENABLED,
      R2_ENDPOINT: 'https://[::1]',
    },
    'the endpoint host has an empty label': {
      ...UPLOAD_ENABLED,
      R2_ENDPOINT: 'https://a..example.com',
    },
    'the endpoint host has a hyphen-terminated label': {
      ...UPLOAD_ENABLED,
      R2_ENDPOINT: 'https://-acct.example.com',
    },
    'the endpoint host is not fully qualified in canonical form': {
      ...UPLOAD_ENABLED,
      R2_ENDPOINT: `https://${ACCOUNT_HOST}.`,
    },
    'the endpoint names a port no service can listen on': {
      ...UPLOAD_ENABLED,
      R2_ENDPOINT: `https://${ACCOUNT_HOST}:0`,
    },
  }

  it.each(Object.entries(REFUSED))(
    'falls back to the baseline policy when %s',
    (_reason, env) => {
      expect(buildContentSecurityPolicy(env)).toBe(BASELINE)
    },
  )

  it('never lets an environment value escape its directive', () => {
    const policy = buildContentSecurityPolicy({
      ...UPLOAD_ENABLED,
      R2_ENDPOINT: 'https://host.example.com/../..;x',
    })
    expect(policy).toBe(BASELINE)
    expect(policy).not.toContain('..')
    expect(policy.split(';').length).toBe(BASELINE.split(';').length)
  })

  /**
   * The property the REFUSED table above is really asserting, stated once
   * against the header text rather than case by case: no hostile endpoint may
   * change the SHAPE of the header. A case that slipped through with a widened
   * host would still be caught here even if someone weakened `toBe(BASELINE)`.
   */
  it.each(Object.entries(REFUSED))(
    'never changes the number of directives or policies when %s',
    (_reason, env) => {
      const policy = buildContentSecurityPolicy(env)
      expect(policy.split(';').length).toBe(BASELINE.split(';').length)
      expect(policy.split(',').length).toBe(1)
      expect(policy).not.toMatch(/[\s]{2}|[\r\n]/)
    },
  )

  it('grants the exact origin for a canonical Cloudflare R2 endpoint', () => {
    expect(buildContentSecurityPolicy(UPLOAD_ENABLED)).toBe(WITH_UPLOAD)
  })

  it('accepts an endpoint whose host is upper-case and grants its canonical form', () => {
    // URL parsing lower-cases an ASCII host, so this is the same endpoint
    // written differently — a validator that rejected it would fail a real
    // deployment closed for no reason.
    const policy = buildContentSecurityPolicy({
      ...UPLOAD_ENABLED,
      R2_ENDPOINT: `https://${ACCOUNT_HOST.toUpperCase()}`,
    })
    expect(policy).toBe(WITH_UPLOAD)
  })

  it('keeps a usable non-default port on the granted origin', () => {
    const connect = directives(
      buildContentSecurityPolicy({
        ...UPLOAD_ENABLED,
        R2_ENDPOINT: `https://${ACCOUNT_HOST}:8443`,
      }),
    ).get('connect-src')
    expect(connect).toBe(`'self' https://${BUCKET}.${ACCOUNT_HOST}:8443`)
  })

  it('permits exactly the origin presignUpload actually signs', async () => {
    const saved = { ...process.env }
    try {
      process.env.R2_ACCOUNT_ID = 'acct0000000000000000000000000000'
      process.env.R2_ENDPOINT = `https://${ACCOUNT_HOST}`
      process.env.R2_ACCESS_KEY_ID = 'TESTACCESSKEYID0000'
      process.env.R2_SECRET_ACCESS_KEY = 'test-secret-access-key-not-real'
      process.env.R2_REGION = 'auto'
      process.env.RESEARCH_REPORT_BUCKET = BUCKET

      // Signed for real (local HMAC, no network, nothing provisioned) so the
      // policy is checked against the URL the browser is genuinely handed —
      // the SDK addresses R2 virtual-hosted style, so the bucket is part of
      // the host and an account-only origin would be the wrong permission.
      const adapter = new R2StorageAdapter('RESEARCH_REPORT_BUCKET')
      const signed = await adapter.presignUpload({
        key: 'uploads/2026/08/11111111-1111-4111-8111-111111111111.md',
        contentType: 'text/markdown',
        byteSize: 4096,
      })
      const origin = new URL(signed.url).origin

      const connect = directives(buildContentSecurityPolicy(UPLOAD_ENABLED)).get('connect-src')
      expect(connect).toBe(`'self' ${origin}`)
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in saved)) delete process.env[key]
      }
      Object.assign(process.env, saved)
    }
  })
})

describe('securityHeaders', () => {
  const HEADERS_BEFORE_CSP = [
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'X-Frame-Options', value: 'DENY' },
    { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
    {
      key: 'Permissions-Policy',
      value: 'camera=(), microphone=(), geolocation=(), payment=()',
    },
    {
      key: 'Strict-Transport-Security',
      value: 'max-age=63072000; includeSubDomains; preload',
    },
  ]

  it('keeps every header the application already sent, unchanged', () => {
    const sent = securityHeaders({})
    for (const header of HEADERS_BEFORE_CSP) {
      expect(sent).toContainEqual(header)
    }
  })

  it('sends the policy under the enforcing header name, not report-only', () => {
    const sent = securityHeaders({})
    const names = sent.map((header) => header.key)
    expect(names).toContain('Content-Security-Policy')
    expect(names).not.toContain('Content-Security-Policy-Report-Only')
  })

  it('sends exactly the built policy', () => {
    const csp = securityHeaders(UPLOAD_ENABLED).find(
      (header) => header.key === 'Content-Security-Policy',
    )
    expect(csp?.value).toBe(WITH_UPLOAD)
  })

  it('sends each header once', () => {
    const names = securityHeaders({}).map((header) => header.key)
    expect(names.length).toBe(new Set(names).size)
  })
})
