/**
 * What Netlify's own edge does to this application's response headers, and on
 * which hosts.
 *
 * This is not configuration and it is not intent. It is observed platform
 * behaviour, recorded once so that a test which runs into it can tell it apart
 * from a regression in the application — the two look identical in a response,
 * and only one of them is this repository's fault.
 *
 * The observation. Deploy 6a742298d75a5c80dabebe57 was built from a tree whose
 * netlify.toml declares `Strict-Transport-Security: max-age=63072000;
 * includeSubDomains; preload` in a global `[[headers]]` rule — Netlify's own
 * documented way to set a header at its edge, and the same mechanism the four
 * other fixed security headers in that file use. The draft preview answered
 * `max-age=31536000; includeSubDomains; preload` anyway: on a prerendered
 * route, on a dynamic route, and on a 404 alike. In the same run the
 * Content-Security-Policy arrived exact and enforcing on all three, so the
 * deploy was not stale and the file was not being ignored. HSTS specifically is
 * not this application's to set on a `*.netlify.app` hostname.
 *
 * Why that is the platform's answer rather than a bug worth working around:
 * Netlify terminates TLS for `netlify.app` itself, and a `Strict-Transport-
 * Security` header on a shared domain is a statement about that domain. With
 * `includeSubDomains; preload`, a two-year commitment issued by one preview
 * would be a commitment made on behalf of every other site served from the same
 * name. The platform states its own value there and does not let a tenant
 * lengthen it. There is no configuration that changes this, so it is documented
 * as an external constraint instead of chased.
 *
 * The constraint is bounded to hosts Netlify owns. Where this application owns
 * the hostname — a custom domain, or a local `next start` — nothing intercepts
 * the header and the application's own value is the one that must arrive. That
 * boundary is the whole point of this module: it lets a remote test accept the
 * platform value on a preview host without also accepting it, silently, on the
 * hosts where receiving it would mean the application had actually regressed.
 */

/**
 * The exact Strict-Transport-Security value Netlify's edge serves on its own
 * hostnames, as delivered by deploy 6a742298d75a5c80dabebe57.
 *
 * Written out as one literal, and compared against as one literal. A test that
 * loosened this to "some max-age" or "at least a year" would go on passing if
 * the platform ever dropped `includeSubDomains`, shortened the window, or
 * stopped sending the header — none of which this application could fix, but
 * all of which it needs to find out about rather than absorb.
 */
export const NETLIFY_PLATFORM_HSTS = 'max-age=31536000; includeSubDomains; preload'

/**
 * True when Netlify, not this application, owns the certificate for `url`'s
 * host: any `*.netlify.app` name, which is what deploy previews, branch deploys
 * and an unconfigured production site are all served from.
 *
 * A suffix test on the parsed hostname, not a substring test on the URL.
 * `https://netlify.app.example.com/` and `https://example.com/?from=netlify.app`
 * are not Netlify hosts, and a substring test would hand both of them the
 * platform exemption below — which is exactly the direction an exemption must
 * never be wrong in, since it turns a real missing header into a pass.
 */
export function isNetlifyPlatformHost(url: string): boolean {
  const { hostname } = new URL(url)
  return hostname === 'netlify.app' || hostname.endsWith('.netlify.app')
}

/**
 * The single Strict-Transport-Security value a response from `url` is allowed
 * to carry.
 *
 * On a host Netlify owns: the platform's value, exactly, and nothing else — not
 * a weaker one, not an absent header, and not the application's own value
 * either, because that would mean this module's premise had stopped being true
 * and the tests built on it are no longer describing the deployment.
 *
 * Everywhere else: `applicationValue`, unchanged. This function only ever
 * relaxes the expectation on the one host class where the application has been
 * proven not to be in control, and it is the caller's application value that
 * travels through it, so a weakening in next.config.ts still fails every test
 * that uses it.
 */
export function expectedStrictTransportSecurity(url: string, applicationValue: string): string {
  return isNetlifyPlatformHost(url) ? NETLIFY_PLATFORM_HSTS : applicationValue
}
