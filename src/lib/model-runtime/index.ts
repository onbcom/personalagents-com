/**
 * ModelRuntimeAdapter.
 *
 * The application asks for research through this interface and never through a
 * model SDK. Both implementations are asynchronous and neither makes a metered
 * API call:
 *
 *   hermes_job — the job waits in the queue for the Hermes CEO profile to lease.
 *   manual     — the job waits in the queue for an operator, who is handed a
 *                rendered brief and pastes a structured result back.
 *
 * They differ only in who is expected to pick the work up. That is why they
 * share a queue, a schema, and a validation path: the fallback cannot drift into
 * a weaker standard of evidence than the primary, because it is the same code.
 *
 * See IMPLEMENTATION-AMENDMENT-2026-08-05.md. Adding a provider SDK, an API key,
 * or a synchronous completion call here is a governance violation, not a
 * refactor.
 */
import { modelRuntimeMode, type ModelRuntimeMode } from '../env'
import { renderBriefMarkdown, resultTemplate } from './manual'
import { enqueueJob, type EnqueueInput, type JobRow } from './queue'

export type ModelRuntimeAdapter = {
  readonly mode: ModelRuntimeMode
  /** Queues research. Returns immediately; results arrive later, via review. */
  request(input: EnqueueInput): Promise<JobRow>
  /**
   * Instructions for whoever performs the job. Non-null only in manual mode,
   * where a human needs the brief rendered; the worker reads the job row.
   */
  brief(args: { jobId: string; kind: string; brief: unknown }): string | null
}

function hermesJobAdapter(): ModelRuntimeAdapter {
  return {
    mode: 'hermes_job',
    request: enqueueJob,
    brief: () => null,
  }
}

function manualAdapter(): ModelRuntimeAdapter {
  return {
    mode: 'manual',
    request: enqueueJob,
    brief: renderBriefMarkdown,
  }
}

/** Resolved per call, so flipping the mode does not require a redeploy. */
export function modelRuntime(): ModelRuntimeAdapter {
  return modelRuntimeMode() === 'hermes_job'
    ? hermesJobAdapter()
    : manualAdapter()
}

export { renderBriefMarkdown, resultTemplate }
export * from './queue'
export * from './schemas'
export { canonicalJson, payloadDigest } from './canonical'
