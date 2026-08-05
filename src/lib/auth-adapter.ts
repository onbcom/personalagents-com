/**
 * NextAuth v4 database Adapter, hand-written over the `pg` driver.
 *
 * `@auth/pg-adapter` is not on the approved dependency list, and extending
 * that list requires a governance review this project has not run. This
 * adapter uses only the already-approved `pg` dependency (via `sql`/`sqlOne`
 * in ./db) to implement the same contract, so no new dependency is added.
 *
 * Schema: migrations/0001_identity.sql. Columns are snake_case; NextAuth's
 * Adapter types are camelCase, so every method here does an explicit
 * row<->object mapping at the boundary.
 */
import type {
  Adapter,
  AdapterAccount,
  AdapterSession,
  AdapterUser,
  VerificationToken,
} from 'next-auth/adapters'
import { sql, sqlOne } from './db'

interface UserRow {
  id: string
  name: string | null
  email: string
  email_verified: Date | null
  image: string | null
}

interface SessionRow {
  session_token: string
  user_id: string
  expires: Date
}

interface VerificationTokenRow {
  identifier: string
  token: string
  expires: Date
}

function toAdapterUser(row: UserRow): AdapterUser {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    emailVerified: row.email_verified,
    image: row.image,
  }
}

function toAdapterSession(row: SessionRow): AdapterSession {
  return {
    sessionToken: row.session_token,
    userId: row.user_id,
    expires: row.expires,
  }
}

function toVerificationToken(row: VerificationTokenRow): VerificationToken {
  return {
    identifier: row.identifier,
    token: row.token,
    expires: row.expires,
  }
}

export function PgAdapter(): Adapter {
  return {
    async createUser(user: Omit<AdapterUser, 'id'>) {
      const row = await sqlOne<UserRow>(
        `INSERT INTO users (name, email, email_verified, image)
         VALUES ($1, $2, $3, $4)
         RETURNING id, name, email, email_verified, image`,
        [
          user.name ?? null,
          user.email,
          user.emailVerified ?? null,
          user.image ?? null,
        ],
      )
      if (!row) {
        throw new Error('createUser: insert returned no row')
      }
      return toAdapterUser(row)
    },

    async getUser(id) {
      const row = await sqlOne<UserRow>(
        `SELECT id, name, email, email_verified, image FROM users WHERE id = $1`,
        [id],
      )
      return row ? toAdapterUser(row) : null
    },

    async getUserByEmail(email) {
      // Case-insensitive to match the users_email_lower_key unique index —
      // otherwise the same address in a different case would look "not found"
      // here and then fail the insert with a constraint violation.
      const row = await sqlOne<UserRow>(
        `SELECT id, name, email, email_verified, image
           FROM users
          WHERE lower(email) = lower($1)`,
        [email],
      )
      return row ? toAdapterUser(row) : null
    },

    async getUserByAccount({ provider, providerAccountId }) {
      const row = await sqlOne<UserRow>(
        `SELECT u.id, u.name, u.email, u.email_verified, u.image
           FROM users u
           JOIN accounts a ON a.user_id = u.id
          WHERE a.provider = $1
            AND a.provider_account_id = $2`,
        [provider, providerAccountId],
      )
      return row ? toAdapterUser(row) : null
    },

    async updateUser(user) {
      const row = await sqlOne<UserRow>(
        `UPDATE users
            SET name = COALESCE($2, name),
                email = COALESCE($3, email),
                email_verified = $4,
                image = COALESCE($5, image),
                updated_at = now()
          WHERE id = $1
        RETURNING id, name, email, email_verified, image`,
        [
          user.id,
          user.name ?? null,
          user.email ?? null,
          user.emailVerified ?? null,
          user.image ?? null,
        ],
      )
      if (!row) {
        throw new Error(`updateUser: no user with id ${user.id}`)
      }
      return toAdapterUser(row)
    },

    async deleteUser(userId) {
      // ON DELETE CASCADE (see migration) removes the user's accounts and
      // sessions in the same statement.
      await sql(`DELETE FROM users WHERE id = $1`, [userId])
    },

    async linkAccount(account: AdapterAccount) {
      await sql(
        `INSERT INTO accounts
           (user_id, type, provider, provider_account_id, refresh_token,
            access_token, expires_at, token_type, scope, id_token, session_state)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          account.userId,
          account.type,
          account.provider,
          account.providerAccountId,
          account.refresh_token ?? null,
          account.access_token ?? null,
          account.expires_at ?? null,
          account.token_type ?? null,
          account.scope ?? null,
          account.id_token ?? null,
          account.session_state ?? null,
        ],
      )
    },

    async unlinkAccount({
      provider,
      providerAccountId,
    }: Pick<AdapterAccount, 'provider' | 'providerAccountId'>) {
      await sql(
        `DELETE FROM accounts WHERE provider = $1 AND provider_account_id = $2`,
        [provider, providerAccountId],
      )
    },

    async createSession({ sessionToken, userId, expires }) {
      const row = await sqlOne<SessionRow>(
        `INSERT INTO sessions (session_token, user_id, expires)
         VALUES ($1, $2, $3)
         RETURNING session_token, user_id, expires`,
        [sessionToken, userId, expires],
      )
      if (!row) {
        throw new Error('createSession: insert returned no row')
      }
      return toAdapterSession(row)
    },

    async getSessionAndUser(sessionToken) {
      // Single JOIN query rather than a session lookup followed by a user
      // lookup, so a database-backed session check is one round trip.
      interface JoinedRow extends SessionRow {
        user_id_col: string
        user_name: string | null
        user_email: string
        user_email_verified: Date | null
        user_image: string | null
      }
      const row = await sqlOne<JoinedRow>(
        `SELECT s.session_token, s.user_id, s.expires,
                u.id AS user_id_col, u.name AS user_name, u.email AS user_email,
                u.email_verified AS user_email_verified, u.image AS user_image
           FROM sessions s
           JOIN users u ON u.id = s.user_id
          WHERE s.session_token = $1`,
        [sessionToken],
      )
      if (!row) return null

      return {
        session: toAdapterSession(row),
        user: toAdapterUser({
          id: row.user_id_col,
          name: row.user_name,
          email: row.user_email,
          email_verified: row.user_email_verified,
          image: row.user_image,
        }),
      }
    },

    async updateSession({ sessionToken, expires, userId }) {
      const row = await sqlOne<SessionRow>(
        `UPDATE sessions
            SET expires = COALESCE($2, expires),
                user_id = COALESCE($3, user_id)
          WHERE session_token = $1
        RETURNING session_token, user_id, expires`,
        [sessionToken, expires ?? null, userId ?? null],
      )
      return row ? toAdapterSession(row) : null
    },

    async deleteSession(sessionToken) {
      const row = await sqlOne<SessionRow>(
        `DELETE FROM sessions WHERE session_token = $1
         RETURNING session_token, user_id, expires`,
        [sessionToken],
      )
      return row ? toAdapterSession(row) : null
    },

    async createVerificationToken(token) {
      const row = await sqlOne<VerificationTokenRow>(
        `INSERT INTO verification_token (identifier, token, expires)
         VALUES ($1, $2, $3)
         RETURNING identifier, token, expires`,
        [token.identifier, token.token, token.expires],
      )
      return row ? toVerificationToken(row) : null
    },

    async useVerificationToken({ identifier, token }) {
      // DELETE ... RETURNING in one statement is a security property, not an
      // optimisation: it makes "read the token" and "consume the token"
      // atomic, so two concurrent requests racing on the same token cannot
      // both see it as valid. A separate SELECT-then-DELETE would leave a
      // window where the token could be used twice.
      const row = await sqlOne<VerificationTokenRow>(
        `DELETE FROM verification_token
          WHERE identifier = $1 AND token = $2
        RETURNING identifier, token, expires`,
        [identifier, token],
      )
      return row ? toVerificationToken(row) : null
    },
  }
}
