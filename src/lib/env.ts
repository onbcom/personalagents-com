/**
 * Server-side environment access.
 *
 * Two rules this module exists to enforce:
 *
 *   1. Nothing here may be imported into a client component. Every value is a
 *      server secret or a server-only setting. Client-visible configuration uses
 *      NEXT_PUBLIC_ vars read directly at the call site.
 *   2. Validation happens at first use, not at import. Next builds this project
 *      without a database, R2 credentials, or an auth secret present, and a
 *      module-level throw would turn a missing optional integration into a
 *      broken build.
 *
 * Note what is deliberately absent: there is no model-provider API key here, and
 * adding one is a governance violation. See
 * IMPLEMENTATION-AMENDMENT-2026-08-05.md.
 */
import { z } from 'zod'

class MissingConfigError extends Error {
  readonly code = 'missing_config'

  constructor(names: string[]) {
    super(
      `Missing required environment variable(s): ${names.join(', ')}. See .env.example.`,
    )
    this.name = 'MissingConfigError'
  }
}

function require_(names: string[]): Record<string, string> {
  const missing: string[] = []
  const out: Record<string, string> = {}

  for (const name of names) {
    const value = process.env[name]
    if (!value) missing.push(name)
    else out[name] = value
  }

  if (missing.length > 0) throw new MissingConfigError(missing)
  return out
}

/** Parses a positive-integer env var, falling back when unset or malformed. */
function intEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

// ---------------------------------------------------------------------------
// Model runtime
// ---------------------------------------------------------------------------

export const ModelRuntimeMode = z.enum(['hermes_job', 'manual'])
export type ModelRuntimeMode = z.infer<typeof ModelRuntimeMode>

/**
 * The only two permitted processing modes.
 *
 * `hermes_job` — work is queued for the Hermes CEO profile to lease.
 * `manual`     — work is exported for an operator and the result pasted back.
 *
 * Both are asynchronous and neither calls a metered model API. An unrecognised
 * value fails closed to `manual` rather than defaulting to something automatic.
 */
export function modelRuntimeMode(): ModelRuntimeMode {
  const parsed = ModelRuntimeMode.safeParse(process.env.MODEL_RUNTIME_MODE)
  return parsed.success ? parsed.data : 'manual'
}

export function hermesWorkerId(): string {
  return process.env.HERMES_WORKER_ID ?? 'unassigned'
}

/** Job leases are capped at one hour so a stuck worker cannot hold work forever. */
export function jobLeaseSeconds(): number {
  return Math.min(intEnv('JOB_LEASE_SECONDS', 900), 3600)
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

/**
 * Whether the Google OAuth provider is enabled for this deployment.
 *
 * Defaults to true (enabled) so an unset variable changes nothing about
 * production: authConfig() still requires AUTH_GOOGLE_ID/AUTH_GOOGLE_SECRET and
 * still throws MissingConfigError if they are absent, exactly as before this
 * phase touched anything. Only an explicit 'false' switches to the
 * OAuth-disabled mode a non-production preview environment needs (Phase 5 Rule
 * E-2: block, never stub — no invented credential is ever issued, so the
 * sign-in surface this deployment presents stays honest about what it can and
 * cannot do).
 */
export function googleAuthEnabled(): boolean {
  return process.env.AUTH_GOOGLE_ENABLED !== 'false'
}

export function authConfig(): {
  secret: string
  google: { enabled: true; id: string; secret: string } | { enabled: false }
} {
  const { AUTH_SECRET } = require_(['AUTH_SECRET'])
  if (!googleAuthEnabled()) {
    return { secret: AUTH_SECRET as string, google: { enabled: false } }
  }
  const env = require_(['AUTH_GOOGLE_ID', 'AUTH_GOOGLE_SECRET'])
  return {
    secret: AUTH_SECRET as string,
    google: {
      enabled: true,
      id: env.AUTH_GOOGLE_ID as string,
      secret: env.AUTH_GOOGLE_SECRET as string,
    },
  }
}

/**
 * Emergency/bootstrap allowlist from the environment.
 *
 * The authoritative allowlist is the `operator_allowlist` table. This exists so
 * the first operator can sign in before any row exists, and so access can be cut
 * by changing an environment variable if the database is unreachable. An address
 * must satisfy BOTH lists in production — see src/lib/auth.ts.
 */
export function bootstrapAllowedEmails(): string[] {
  return (process.env.ADMIN_ALLOWED_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
}

// ---------------------------------------------------------------------------
// Owner alerts
// ---------------------------------------------------------------------------

const OwnerAlertAddress = z.string().trim().min(3).max(320).email()

/**
 * Where an implementation-assistance request is announced to a human.
 *
 * Returns null rather than throwing, and null rather than the raw value, for two
 * different reasons.
 *
 * Null-not-throw: a deployment with no owner address is a misconfiguration, not
 * a crash. The visitor's request is already committed by the time anything tries
 * to alert on it, and a throw here would turn "nobody was told" into "the
 * submission failed" — which would be a false statement about a request that is
 * sitting in the database. The caller records `not_configured` against the row
 * instead, so the gap is visible in the operator queue rather than invisible in
 * a log.
 *
 * Null-not-garbage: a value that is not an address cannot be mailed, and
 * handing it to the provider would produce a rejected send that reads, in the
 * request's own state, as a delivery failure. An unparseable address is a
 * configuration fact and is reported as one.
 *
 * Lower-cased so the same mailbox configured two ways is one mailbox — the
 * dedupe key and the `email_sends` log both key off what this returns.
 */
export function ownerAlertEmail(): string | null {
  const parsed = OwnerAlertAddress.safeParse(process.env.OWNER_ALERT_EMAIL)
  return parsed.success ? parsed.data.toLowerCase() : null
}

// ---------------------------------------------------------------------------
// Abuse controls
// ---------------------------------------------------------------------------

/**
 * Salt for hashing client identifiers before they are stored for rate limiting.
 *
 * Storing a raw IP address turns a rate-limit table into a visitor log. Hashing
 * with a server-held salt keeps the limiter working while making the stored
 * value useless to anyone who reads the table.
 */
export function rateLimitSalt(): string {
  const salt = process.env.RATE_LIMIT_HASH_SALT
  if (!salt) throw new MissingConfigError(['RATE_LIMIT_HASH_SALT'])
  return salt
}

export function turnstileSecret(): string | null {
  return process.env.TURNSTILE_SECRET_KEY ?? null
}

// ---------------------------------------------------------------------------
// Outbound fetching
// ---------------------------------------------------------------------------

/** Hard ceiling on any fetched source document, to bound memory and cost. */
export function maxFetchBytes(): number {
  return intEnv('MAX_FETCH_BYTES', 10 * 1024 * 1024)
}

/**
 * Ceiling on a Deep Research report submitted through the admin request body.
 *
 * Deliberately much smaller than `maxFetchBytes()`: SPEC.md §8.3 requires large
 * reports to go directly to private storage through a presigned URL rather than
 * through a Netlify request body. This cap is what keeps them off that path.
 */
export function maxReportBytes(): number {
  return intEnv('MAX_REPORT_BYTES', 4 * 1024 * 1024)
}

/**
 * Absolute ceiling on a direct-to-storage report, whatever the environment says.
 *
 * Finalize has to hold the whole object in memory to hash it — R2 states an
 * object's ETag, not its SHA-256, so the only way to know what the bytes are is
 * to read them (src/lib/research/upload.ts). That makes this number a memory
 * bound on a serverless function, not a preference, so a mistyped env var may
 * lower it and may not raise it.
 */
const DIRECT_UPLOAD_HARD_MAX_BYTES = 64 * 1024 * 1024

/**
 * Ceiling on a Deep Research report uploaded straight to private storage.
 *
 * Larger than `maxReportBytes()` because the bytes never touch a request body,
 * and still bounded because they do have to be read back to be verified. A
 * Deep Research export is prose: 32 MB is roughly an order of magnitude beyond
 * the largest plausible report, which is the size an accident is caught at.
 */
export function maxDirectUploadReportBytes(): number {
  return Math.min(
    intEnv('MAX_DIRECT_REPORT_BYTES', 32 * 1024 * 1024),
    DIRECT_UPLOAD_HARD_MAX_BYTES,
  )
}

/**
 * How long the signed upload URL works — the window the BYTES have to arrive in.
 *
 * Capped at the storage adapter's own 900-second presigned-upload maximum. A URL
 * that outlived nothing would be a standing write credential against the
 * evidence bucket; 15 minutes is enough for a 32 MB upload on a slow connection.
 *
 * This is not the deadline for finalizing. That is this plus
 * `finalizeGraceSeconds()`, and the two are separate on purpose — see below.
 */
export function uploadReservationTtlSeconds(): number {
  return Math.min(intEnv('UPLOAD_RESERVATION_TTL_SECONDS', 900), 900)
}

/**
 * How long a reservation stays claimable AFTER its upload URL has died.
 *
 * Without this, the two instants coincided and an upload that used its whole
 * window — the large slow transfer this path exists for — reached finalize with
 * the reservation already expired, and correct, complete bytes sitting in the
 * bucket were refused.
 *
 * Extending the claim past the URL costs nothing in trust: `finalizeReportUpload`
 * re-derives size, media type and SHA-256 from the stored object and trusts
 * nothing the client sends, and once the URL is dead the staging key cannot be
 * written again — so a late finalize is verifying frozen bytes. What the grace
 * must NOT be is generous: the reservation still counts against the operator's
 * open-credential cap until it settles, so this is a small bound, not a spare
 * afternoon.
 */
export function finalizeGraceSeconds(): number {
  return Math.min(intEnv('UPLOAD_FINALIZE_GRACE_SECONDS', 600), 3600)
}

/**
 * How long a finalize may run before the sweep records that it has not reported back.
 *
 * A reservation stuck in 'finalizing' is fail-closed already — no other finalize
 * can claim it, so nothing is created — but it is also unreadable as an outcome.
 * This bound is what lets the sweep close it. Note what the sweep does NOT do
 * with this number: it cannot abort a running finalize, so it cannot know that a
 * slow one is dead, and it states a hedge rather than a diagnosis. A finalize
 * that commits afterwards reconciles the row.
 */
export function finalizeStaleSeconds(): number {
  return Math.min(intEnv('UPLOAD_FINALIZE_STALE_SECONDS', 900), 3600)
}

/**
 * Whether the direct-to-storage upload path may mint a signed URL at all.
 *
 * Fail-closed and default false, because two prerequisites of this feature live
 * in Cloudflare rather than in this repository and neither can be created from
 * here (the R2 token is still blocked — see the Phase 0 capability matrix):
 *
 *   1. A bucket CORS policy on RESEARCH_REPORT_BUCKET permitting `PUT` from the
 *      admin origin with the `Content-Type` and `Content-Length` request
 *      headers. Without it the browser's preflight fails and no byte is sent.
 *   2. An R2 lifecycle rule expiring objects under the `uploads/` prefix.
 *      `StorageAdapter` has no delete verb by design, so without that rule every
 *      abandoned staging object is permanent and the application cannot remove it.
 *
 * Setting this to `true` is an assertion by the owner that BOTH exist. It is
 * deliberately not inferred from the presence of R2 credentials: credentials
 * prove a key exists, not that the bucket is configured — which is the exact
 * failure this project's capability rule exists to refuse.
 */
export type DirectUploadReadiness =
  | { ready: true; origin: string }
  | { ready: false; reason: 'not_enabled' | 'rebuild_required' }

/**
 * Whether a signed upload URL may be minted, and if not, which fact is missing.
 *
 * Two conditions, and the second is the one an earlier version of this file did
 * not have. `R2_DIRECT_UPLOAD_READY` is read per request; the
 * Content-Security-Policy that decides whether the browser is allowed to send
 * the `PUT` at all is assembled in next.config.ts and BAKED INTO THE BUILD. An
 * independent review ran the built app with the flag flipped on in the server
 * environment and watched the delivered header stay at `connect-src 'self'` —
 * so the server would mint a valid credential for a request the browser it just
 * served would refuse, surfacing as a bare "Failed to fetch" that the uploader
 * attributes to bucket CORS. Wrong place to look, and nothing in the code said so.
 *
 * `CSP_DIRECT_UPLOAD_ORIGIN` is what fixes that: next.config.ts derives the
 * storage origin ONCE, puts it in the header, and puts the same value into the
 * build's environment (`env` in next.config.ts, which Next inlines at build
 * time). This function reads only that marker — it does not re-derive the
 * origin, because a second derivation would be a second thing that can disagree.
 * An empty marker means the build granted nothing, whatever the process says.
 */
export function directUploadReadiness(): DirectUploadReadiness {
  if (process.env.R2_DIRECT_UPLOAD_READY !== 'true') {
    return { ready: false, reason: 'not_enabled' }
  }
  const origin = process.env.CSP_DIRECT_UPLOAD_ORIGIN
  if (!origin) return { ready: false, reason: 'rebuild_required' }
  return { ready: true, origin }
}

export function directUploadReady(): boolean {
  return directUploadReadiness().ready
}

/**
 * How many signed upload URLs one operator may hold at once.
 *
 * Each open reservation is a live write credential against the evidence bucket
 * whose object the application cannot delete. A careless or compromised
 * operator session should not be able to mint them in a loop, so the count of
 * an operator's own unexpired open reservations is a hard gate on reserving
 * another one.
 */
export function maxActiveReservationsPerOperator(): number {
  return Math.min(intEnv('UPLOAD_MAX_ACTIVE_RESERVATIONS', 3), 20)
}

/** How many reservations one operator may create inside `reservationRateWindowSeconds()`. */
export function maxReservationsPerWindow(): number {
  return Math.min(intEnv('UPLOAD_RESERVATIONS_PER_WINDOW', 12), 200)
}

/** The rolling window the per-operator reservation rate limit is counted over. */
export function reservationRateWindowSeconds(): number {
  return Math.min(intEnv('UPLOAD_RESERVATION_RATE_WINDOW_SECONDS', 3600), 86_400)
}

export function sourceFetchUserAgent(): string {
  return (
    process.env.SOURCE_FETCH_USER_AGENT ??
    'PersonalAgentsBot/1.0 (+https://personalagents.com/methodology/)'
  )
}

// ---------------------------------------------------------------------------
// Voice
// ---------------------------------------------------------------------------

/**
 * Voice is off unless explicitly enabled AND fully configured.
 *
 * The amendment requires voice to stay disabled until its gates pass, so this
 * returns false on anything other than an exact opt-in with credentials present.
 */
export function voiceEnabled(): boolean {
  if (process.env.NEXT_PUBLIC_VOICE_ENABLED !== 'true') return false
  return Boolean(
    process.env.VOICEGENIE_API_KEY &&
      process.env.VOICEGENIE_WORKSPACE_ID &&
      process.env.VOICEGENIE_CAMPAIGN_ID,
  )
}

export { MissingConfigError }
