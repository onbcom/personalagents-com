/**
 * Server component wrapper for operator sign-in.
 *
 * Reads `googleAuthEnabled()` server-side — `src/lib/env.ts` is server-only by
 * module convention — and passes the result down to the client panel as an
 * ordinary prop, rather than mirroring it into a second NEXT_PUBLIC_ variable.
 */
import { googleAuthEnabled } from '@/lib/env'
import SignInPanel from './sign-in-panel'

export default function SignInPage() {
  return <SignInPanel googleEnabled={googleAuthEnabled()} />
}
