/**
 * The VoiceGenie knowledge release list.
 *
 * This is the entry point to SPEC.md rev 2.3 §14.3/§14.4/§14.5/§14.8's
 * approval-gated release pipeline for "Persia": generate a draft from the
 * current evidence and rubric, then review and approve one at
 * /admin/voice/[id]/. Nothing on this page, or reachable from it, calls
 * VoiceGenie or any other network endpoint — generation only writes a
 * database row, and approval only advances its state. See
 * @/lib/voice/knowledge.ts.
 */
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { currentOperator } from '@/lib/session'
import { listVoiceKnowledgeReleases } from '@/lib/voice/knowledge'
import { ActionForm } from '../_components/action-form'
import { generateVoiceKnowledgeReleaseAction } from './actions'

export const dynamic = 'force-dynamic'
export const metadata = { robots: { index: false, follow: false } }

const STATE_LABEL: Record<string, string> = {
  draft: 'Draft — awaiting review',
  approved: 'Approved — ready to export',
  superseded: 'Superseded',
}

export default async function VoiceKnowledgePage() {
  const operator = await currentOperator()
  if (!operator) redirect('/admin/sign-in/')

  let releases: Awaited<ReturnType<typeof listVoiceKnowledgeReleases>> = []
  let loadError: string | null = null
  try {
    releases = await listVoiceKnowledgeReleases(50)
  } catch (error) {
    console.error('[admin voice] release list read failed', error)
    loadError = error instanceof Error ? error.message : 'Unknown error.'
  }

  return (
    <div className="mx-auto max-w-4xl px-5 py-12">
      <Link href="/admin/" className="text-sm underline">
        ← Review queue
      </Link>

      <header className="mt-4">
        <h1 className="text-3xl">Persia knowledge releases</h1>
        <p className="mt-2 max-w-2xl text-space-700">
          Signed in as {operator.email} ({operator.role}). A release is the single, site-wide
          document that says what Persia — the AI voice guide — may know and say on a call. It is
          built from the same publishable claims a public page would show, plus the active
          recommendation rubric. Generating one writes a draft only. Approving one makes it the
          release an operator may export as a file for manual loading into VoiceGenie — nothing
          here uploads it automatically.
        </p>
      </header>

      <section className="mt-10 border-t border-space-200 pt-8">
        <h2 className="text-xl">Generate a draft</h2>
        <p className="mt-2 max-w-2xl text-space-700">
          Builds a new draft from the current evidence and rubric. If nothing has changed since
          the last draft, no duplicate is created.
        </p>
        <div className="mt-5">
          <ActionForm
            action={generateVoiceKnowledgeReleaseAction}
            submitLabel="Generate draft release"
          />
        </div>
      </section>

      <section className="mt-12 border-t border-space-200 pt-8">
        <h2 className="text-xl">Releases</h2>

        {loadError ? (
          <p className="mt-6 rounded-card bg-space-100 p-5 text-sm text-space-700">
            The release list could not be read: {loadError}
          </p>
        ) : releases.length === 0 ? (
          <p className="mt-6 text-space-600">None generated yet.</p>
        ) : (
          <ul className="mt-6 space-y-px overflow-hidden rounded-card border border-space-200 bg-space-200">
            {releases.map((release) => (
              <li
                key={release.id}
                className="flex flex-wrap items-baseline justify-between gap-3 bg-white p-5"
              >
                <div>
                  <Link href={`/admin/voice/${release.id}/`} className="underline">
                    v{release.version}
                  </Link>
                  <p className="mt-1 text-sm text-space-600">
                    {STATE_LABEL[release.state] ?? release.state} · sha256{' '}
                    {release.contentSha256.slice(0, 12)}…
                  </p>
                </div>
                <time className="font-mono text-xs text-space-600">
                  {release.createdAt.toISOString().slice(0, 16).replace('T', ' ')}
                </time>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
