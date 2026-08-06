/**
 * Authentication.
 *
 * There is no public sign-up. This application has exactly one class of user —
 * an operator or reviewer of the research record — and access is by allowlist.
 *
 * The design decision worth stating: an address must pass BOTH the environment
 * bootstrap list and the `operator_allowlist` table when a database is reachable.
 * Requiring both means neither a leaked environment variable nor a compromised
 * database row is sufficient on its own to grant access.
 *
 * Sessions are database-backed rather than JWT. A JWT cannot be revoked before it
 * expires; a row can be deleted. For a system whose entire value is the integrity
 * of what it publishes, immediate revocation is worth the extra query.
 */
import type { NextAuthOptions } from 'next-auth'
import GoogleProvider from 'next-auth/providers/google'
import { authConfig, bootstrapAllowedEmails } from './env'
import { PgAdapter } from './auth-adapter'
import { sql } from './db'

export type OperatorRole = 'reviewer' | 'operator'

/** The only OAuth provider this application configures. */
const EXPECTED_PROVIDER = 'google'

/**
 * Trims and lower-cases an address that arrived as untyped data.
 *
 * Returns null for anything that is not a non-empty string, so a caller can
 * never compare `undefined` with `undefined` and conclude two addresses agree.
 */
function normaliseEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalised = value.trim().toLowerCase()
  return normalised === '' ? null : normalised
}

/**
 * Decides whether the identity Google presented may proceed to the allowlist.
 *
 * The allowlist answers "which address may sign in". This answers the two
 * questions that have to be settled first:
 *
 *   1. Did Google actually verify the address? An account can assert an `email`
 *      it never confirmed, so an unverified address proves nothing about who
 *      controls it — and an operator's address is precisely the one an attacker
 *      would want to assert.
 *   2. Is it the same address the session would be created for? The OAuth
 *      profile and the user record NextAuth is about to persist are separate
 *      objects; if they are allowed to disagree, a verified stranger's profile
 *      can escort an operator's user record through the gate.
 *
 * `profile` is typed `unknown` deliberately. next-auth's `Profile` does not
 * declare `email_verified`, and a field this decision rests on must be checked
 * at runtime rather than asserted into existence at compile time. Only the
 * boolean `true` is accepted: the string `'true'` and the number `1` are what a
 * loosely encoded or tampered-with payload looks like, and both are truthy.
 *
 * Fails CLOSED on every unexpected shape.
 */
export function isVerifiedGoogleIdentity(params: {
  user: { email?: string | null }
  account?: { provider?: string | null } | null
  profile?: unknown
}): boolean {
  if (!params.account || params.account.provider !== EXPECTED_PROVIDER) {
    return false
  }

  const { profile } = params
  if (
    typeof profile !== 'object' ||
    profile === null ||
    Array.isArray(profile)
  ) {
    return false
  }

  const claims = profile as Record<string, unknown>
  if (claims.email_verified !== true) return false

  const verified = normaliseEmail(claims.email)
  const signingIn = normaliseEmail(params.user.email)

  return verified !== null && verified === signingIn
}

/**
 * Looks up an address in the operator allowlist table.
 *
 * Returns null when the address is absent or revoked. A database failure
 * propagates rather than being swallowed — see `isAuthorised`.
 */
async function allowlistRole(email: string): Promise<OperatorRole | null> {
  const rows = await sql<{ role: OperatorRole }>(
    `SELECT role
       FROM operator_allowlist
      WHERE lower(email) = lower($1)
        AND revoked_at IS NULL
      LIMIT 1`,
    [email],
  )
  return rows[0]?.role ?? null
}

/**
 * Decides whether an address may sign in.
 *
 * Fails CLOSED. If the allowlist cannot be read, nobody is admitted — an
 * unavailable database must not become an open door.
 */
export async function isAuthorised(
  email: string | null | undefined,
): Promise<{ allowed: boolean; role: OperatorRole | null }> {
  if (!email) return { allowed: false, role: null }

  const normalised = email.trim().toLowerCase()
  const bootstrap = bootstrapAllowedEmails()

  // The bootstrap list is the outer gate: an address absent from it is refused
  // without a database round trip.
  //
  // An empty list refuses everyone. It is tempting to treat "no list configured"
  // as "no restriction", but that would mean a single unset environment variable
  // silently reduces the AND to the database alone — exactly the compromise this
  // gate exists to survive. A locked-out deploy is recoverable; a quietly
  // single-factor one is not.
  if (!bootstrap.includes(normalised)) {
    return { allowed: false, role: null }
  }

  try {
    const role = await allowlistRole(normalised)
    if (role) return { allowed: true, role }

    // Bootstrap case: the very first operator signs in before any row exists.
    // Permitted only when the table is genuinely empty, so this cannot be used
    // to bypass a revocation.
    const [count] = await sql<{ n: string }>(
      'SELECT count(*)::text AS n FROM operator_allowlist WHERE revoked_at IS NULL',
    )
    if (count?.n === '0' && bootstrap.includes(normalised)) {
      return { allowed: true, role: 'operator' }
    }

    return { allowed: false, role: null }
  } catch (error) {
    console.error('[auth] allowlist lookup failed; denying access', error)
    return { allowed: false, role: null }
  }
}

export function authOptions(): NextAuthOptions {
  const config = authConfig()

  return {
    secret: config.secret,

    // Hand-written over the already-approved `pg` driver rather than adding
    // @auth/pg-adapter — a new dependency requires a new review, and the schema
    // in migrations/0001_identity.sql is ours to match exactly.
    adapter: PgAdapter(),

    providers: config.google.enabled
      ? [
          GoogleProvider({
            clientId: config.google.id,
            clientSecret: config.google.secret,
            authorization: {
              params: {
                // Only identity. This application never acts on a user's Google
                // account, so it asks for no scope that would let it.
                scope: 'openid email profile',
                prompt: 'select_account',
              },
            },
          }),
        ]
      : [],

    session: {
      strategy: 'database',
      maxAge: 60 * 60 * 8,
      updateAge: 60 * 60,
    },

    pages: {
      signIn: '/admin/sign-in/',
      error: '/admin/sign-in/',
    },

    callbacks: {
      async signIn({ user, account, profile }) {
        // Google asserts the address; we still require it to be verified, since
        // an unverified address proves nothing about who controls it.
        //
        // This runs before the allowlist so that a refusal costs no database
        // query — the first query is also the first step towards a persisted
        // user, account, or session row.
        if (!isVerifiedGoogleIdentity({ user, account, profile })) return false

        const { allowed } = await isAuthorised(user.email)
        return allowed
      },

      async session({ session, user }) {
        // Re-check on every session read rather than trusting what was true at
        // sign-in. Revoking access takes effect on the next request, not in
        // eight hours.
        const { allowed, role } = await isAuthorised(user.email)
        if (!allowed) {
          throw new Error('Session holder is no longer authorised.')
        }

        return {
          ...session,
          user: { ...session.user, id: user.id, role },
        }
      },
    },

    events: {
      async signIn({ user }) {
        await sql(
          `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, detail)
           VALUES ('user', $1, 'auth.sign_in', 'user', $1, $2::jsonb)`,
          [user.id, JSON.stringify({ email: user.email })],
        ).catch((error: unknown) => {
          console.error('[auth] failed to record sign-in', error)
        })
      },
    },

    // Cookie security is set explicitly rather than inferred, so a preview
    // deployment cannot silently fall back to insecure cookies.
    useSecureCookies: process.env.NODE_ENV === 'production',
  }
}
