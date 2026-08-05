/**
 * Auth.js route handler.
 *
 * The handler is constructed inside each request rather than at module scope.
 * `authOptions()` reads required secrets and throws when they are absent, and a
 * module-scope call would make an unconfigured environment a BUILD failure
 * instead of a runtime one. The build must succeed without secrets; signing in
 * must not.
 */
import NextAuth from 'next-auth'
import { authOptions } from '@/lib/auth'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ nextauth: string[] }> }

async function handle(request: Request, context: RouteContext): Promise<Response> {
  const handler = NextAuth(authOptions()) as unknown as (
    request: Request,
    context: RouteContext,
  ) => Promise<Response>
  return handler(request, context)
}

export { handle as GET, handle as POST }
