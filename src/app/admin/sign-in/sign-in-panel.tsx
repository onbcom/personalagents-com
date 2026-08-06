'use client'

/**
 * Operator sign-in.
 *
 * There is no public sign-up and no password. Access is Google identity plus an
 * allowlist, so this page has exactly one control. The error text stays vague on
 * purpose: telling an unknown visitor whether an address is on the allowlist
 * would turn this page into a membership oracle.
 *
 * `googleEnabled` is passed down from the server component (`page.tsx`), which
 * reads `googleAuthEnabled()` server-side. When false, this deployment has
 * genuinely registered no Google provider (Phase 5 Rule E-2 — no fake
 * credential is ever configured), so this panel says so honestly instead of
 * offering a button that leads to a dead flow.
 */
import { signIn } from 'next-auth/react'
import { useSearchParams } from 'next/navigation'
import { Suspense } from 'react'

function SignInBody({ googleEnabled }: { googleEnabled: boolean }) {
  const error = useSearchParams().get('error')

  return (
    <div className="mx-auto flex min-h-[70vh] max-w-md flex-col justify-center px-5">
      <h1 className="text-3xl">Operator sign-in</h1>
      <p className="mt-4 text-space-700">
        This area is for the people who review and publish the research record.
        It is not a customer login.
      </p>

      {error ? (
        <p role="alert" className="mt-6 rounded-card bg-space-100 p-4 text-sm text-space-700">
          Sign-in was not completed. If you believe this account should have
          access, ask the site owner to add it.
        </p>
      ) : null}

      {googleEnabled ? (
        <button
          type="button"
          onClick={() => void signIn('google', { callbackUrl: '/admin/' })}
          className="mt-8 rounded-full bg-space-900 px-5 py-3 text-sm font-medium text-white hover:bg-space-700"
        >
          Continue with Google
        </button>
      ) : (
        <p className="mt-6 rounded-card bg-space-100 p-4 text-sm text-space-700">
          Sign-in is unavailable in this environment.
        </p>
      )}
    </div>
  )
}

export default function SignInPanel({ googleEnabled }: { googleEnabled: boolean }) {
  // useSearchParams needs a Suspense boundary so the shell can still render.
  return (
    <Suspense fallback={null}>
      <SignInBody googleEnabled={googleEnabled} />
    </Suspense>
  )
}
