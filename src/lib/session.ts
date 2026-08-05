/**
 * Server-side session access for the admin surface.
 *
 * Every admin page and every server action calls `requireOperator()` first.
 * Guarding at the layout level alone would be a mistake: a server action is
 * reachable by POST without rendering the layout that "protects" it, so the
 * check belongs on the action itself.
 */
import { getServerSession } from 'next-auth'
import { authOptions } from './auth'
import { isAuthorised, type OperatorRole } from './auth'

export type Operator = {
  id: string
  email: string
  role: OperatorRole
}

export class NotAuthorisedError extends Error {
  readonly code = 'not_authorised'

  constructor(message = 'Not authorised.') {
    super(message)
    this.name = 'NotAuthorisedError'
  }
}

/** Returns the signed-in operator, or null. Never throws for an absent session. */
export async function currentOperator(): Promise<Operator | null> {
  const session = await getServerSession(authOptions())
  const user = session?.user as
    | { id?: string; email?: string | null; role?: OperatorRole | null }
    | undefined

  if (!user?.id || !user.email) return null

  // Re-checked here rather than trusted from the session object, because the
  // allowlist may have changed since the session row was written.
  const { allowed, role } = await isAuthorised(user.email)
  if (!allowed || !role) return null

  return { id: user.id, email: user.email, role }
}

/** Throws if there is no authorised operator. Use in every server action. */
export async function requireOperator(): Promise<Operator> {
  const operator = await currentOperator()
  if (!operator) throw new NotAuthorisedError()
  return operator
}

/**
 * Throws unless the operator may make publication decisions.
 *
 * A `reviewer` may approve and reject claims; only an `operator` may change what
 * a platform's publication status is. Separating the two means a reviewer
 * account cannot, on its own, put a page live.
 */
export async function requirePublisher(): Promise<Operator> {
  const operator = await requireOperator()
  if (operator.role !== 'operator') {
    throw new NotAuthorisedError('This action requires the operator role.')
  }
  return operator
}
