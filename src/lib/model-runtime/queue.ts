/**
 * The job queue.
 *
 * This IS the Hermes interface. There is no Hermes HTTP API to call and none is
 * invented here: the application writes a job row, the Hermes CEO profile
 * connects to the same PostgreSQL database under the `hermes_worker` role,
 * leases work, and writes a result row back. The queue is the contract, which
 * means the contract is enforced by grants and constraints rather than by an
 * agreement between two codebases.
 *
 * Properties worth stating, because they are the reason the code is shaped this
 * way rather than more simply:
 *
 *   * Leasing is a single atomic UPDATE ... WHERE, not read-then-write. Two
 *     workers polling simultaneously cannot both win: the second one's WHERE no
 *     longer matches.
 *   * A lease expires. A worker that dies mid-job does not strand it forever.
 *   * Submitting a result never completes a job. `accepted` defaults to false
 *     and only an operator flips it, so a compromised worker can add rows a
 *     human has not read but cannot put anything on the site.
 *   * Every result is stored with the digest of its canonical form, so what was
 *     validated is provably what was kept.
 */
import { sql, sqlOne, transaction } from '../db'
import { hermesWorkerId, jobLeaseSeconds, modelRuntimeMode } from '../env'
import { payloadDigest } from './canonical'
import {
  RESULT_SCHEMA_VERSION,
  ResearchBrief,
  parseResearchResult,
  type JobKind,
  type JobStatus,
  type ResearchResult,
} from './schemas'

export type JobRow = {
  id: string
  kind: JobKind
  platform_id: string | null
  status: JobStatus
  priority: number
  attempts: number
  max_attempts: number
  leased_by: string | null
  lease_expires_at: Date | null
  last_error: string | null
  created_at: Date
}

export type LeasedJob = JobRow & {
  input: { version: number; payload: unknown; materials_prefix: string | null }
}

export class JobError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'not_found'
      | 'invalid_state'
      | 'invalid_payload'
      | 'lease_lost'
      | 'exhausted',
  ) {
    super(message)
    this.name = 'JobError'
  }
}

// ---------------------------------------------------------------------------
// Enqueue
// ---------------------------------------------------------------------------

export type EnqueueInput = {
  kind: JobKind
  platformId?: string | null
  brief: unknown
  priority?: number
  createdBy?: string | null
  materialsPrefix?: string | null
}

/**
 * Creates a job and its version-1 input in one transaction.
 *
 * The brief is validated before the row exists. A job whose brief cannot be
 * understood is not a job anyone can do, and leaving it in the queue would just
 * burn a worker's attempts.
 */
export async function enqueueJob(input: EnqueueInput): Promise<JobRow> {
  const brief = ResearchBrief.safeParse(input.brief)
  if (!brief.success) {
    throw new JobError(
      `Brief failed validation: ${brief.error.issues.map((i) => i.message).join('; ')}`,
      'invalid_payload',
    )
  }

  return transaction(async (client) => {
    const { rows } = await client.query<JobRow>(
      `INSERT INTO jobs (kind, platform_id, priority, created_by)
       VALUES ($1, $2, COALESCE($3, 100), $4)
       RETURNING id, kind, platform_id, status, priority, attempts, max_attempts,
                 leased_by, lease_expires_at, last_error, created_at`,
      [
        input.kind,
        input.platformId ?? null,
        input.priority ?? null,
        input.createdBy ?? null,
      ],
    )
    const job = rows[0]
    if (!job) throw new JobError('Job insert returned no row.', 'invalid_state')

    await client.query(
      `INSERT INTO job_inputs (job_id, version, payload, materials_prefix)
       VALUES ($1, 1, $2::jsonb, $3)`,
      [job.id, JSON.stringify(brief.data), input.materialsPrefix ?? null],
    )

    await client.query(
      `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, detail)
       VALUES ('user', $1, 'job.enqueued', 'job', $2, $3::jsonb)`,
      [
        input.createdBy ?? null,
        job.id,
        JSON.stringify({ kind: input.kind, mode: modelRuntimeMode() }),
      ],
    )

    return job
  })
}

// ---------------------------------------------------------------------------
// Lease (worker side — runs under the hermes_worker role)
// ---------------------------------------------------------------------------

/**
 * Claims the next available job.
 *
 * "Available" means pending and due, or leased with a lapsed lease. The whole
 * decision happens inside one UPDATE so that concurrent workers serialise on the
 * row lock instead of racing. `FOR UPDATE SKIP LOCKED` lets a second worker move
 * on to the next row rather than block behind the first.
 */
export async function leaseNextJob(
  options: { workerId?: string; kinds?: JobKind[] } = {},
): Promise<LeasedJob | null> {
  const workerId = options.workerId ?? hermesWorkerId()
  const leaseSeconds = jobLeaseSeconds()
  const kinds = options.kinds ?? null

  const job = await sqlOne<JobRow>(
    `UPDATE jobs
        SET status           = 'leased',
            leased_by        = $1,
            leased_at        = now(),
            lease_expires_at = now() + make_interval(secs => $2::double precision),
            attempts         = attempts + 1,
            updated_at       = now()
      WHERE id = (
        SELECT id
          FROM jobs
         WHERE run_after <= now()
           AND attempts < max_attempts
           AND ($3::text[] IS NULL OR kind = ANY ($3::text[]))
           AND (
                 status = 'pending'
                 OR (status = 'leased' AND lease_expires_at < now())
               )
         ORDER BY priority ASC, run_after ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
      )
      RETURNING id, kind, platform_id, status, priority, attempts, max_attempts,
                leased_by, lease_expires_at, last_error, created_at`,
    [workerId, leaseSeconds, kinds],
  )

  if (!job) return null

  const input = await sqlOne<{
    version: number
    payload: unknown
    materials_prefix: string | null
  }>(
    `SELECT version, payload, materials_prefix
       FROM job_inputs
      WHERE job_id = $1
      ORDER BY version DESC
      LIMIT 1`,
    [job.id],
  )

  if (!input) {
    throw new JobError(`Job ${job.id} has no input row.`, 'invalid_state')
  }

  return { ...job, input }
}

/** Extends a lease held by this worker. Fails if the lease was already lost. */
export async function heartbeatJob(
  jobId: string,
  workerId = hermesWorkerId(),
): Promise<void> {
  const row = await sqlOne<{ id: string }>(
    `UPDATE jobs
        SET lease_expires_at = now() + make_interval(secs => $3::double precision),
            updated_at       = now()
      WHERE id = $1 AND leased_by = $2 AND status = 'leased'
      RETURNING id`,
    [jobId, workerId, jobLeaseSeconds()],
  )
  if (!row) {
    throw new JobError(
      `Lease on job ${jobId} is no longer held by ${workerId}.`,
      'lease_lost',
    )
  }
}

// ---------------------------------------------------------------------------
// Submit
// ---------------------------------------------------------------------------

export type SubmitOutcome = {
  jobId: string
  resultId: string
  version: number
  payloadSha256: string
}

/**
 * Stores a validated result against a job.
 *
 * Note the two things this does NOT do: it does not mark the job succeeded, and
 * it does not create any claim. It moves the job to `submitted`, which is a
 * state that means "a human owes this a read".
 *
 * `submittedVia` distinguishes the leased worker from the manual paste-back
 * path. Both are asynchronous and neither calls a metered model API; the
 * difference matters only for provenance.
 */
export async function submitJobResult(args: {
  jobId: string
  payload: unknown
  submittedVia: 'hermes_job' | 'manual'
  submittedBy: string
}): Promise<SubmitOutcome> {
  const parsed = parseResearchResult(args.payload)
  if (!parsed.ok) {
    throw new JobError(
      `Result failed validation:\n${parsed.issues.join('\n')}`,
      'invalid_payload',
    )
  }

  const value: ResearchResult = parsed.value
  const digest = payloadDigest(value)

  return transaction(async (client) => {
    // The worker path must still hold its lease. The manual path is an operator
    // acting deliberately and is allowed to submit against a lapsed lease.
    const { rows: jobRows } = await client.query<{
      id: string
      status: JobStatus
      leased_by: string | null
    }>(
      `SELECT id, status, leased_by FROM jobs WHERE id = $1 FOR UPDATE`,
      [args.jobId],
    )
    const job = jobRows[0]
    if (!job) throw new JobError(`Job ${args.jobId} not found.`, 'not_found')

    if (job.status === 'succeeded' || job.status === 'cancelled') {
      throw new JobError(
        `Job ${args.jobId} is ${job.status} and accepts no further results.`,
        'invalid_state',
      )
    }

    if (
      args.submittedVia === 'hermes_job' &&
      job.leased_by !== args.submittedBy
    ) {
      throw new JobError(
        `Job ${args.jobId} is not leased by ${args.submittedBy}.`,
        'lease_lost',
      )
    }

    const { rows: versionRows } = await client.query<{ next: number }>(
      `SELECT COALESCE(max(version), 0) + 1 AS next FROM job_results WHERE job_id = $1`,
      [args.jobId],
    )
    const version = versionRows[0]?.next ?? 1

    const { rows: resultRows } = await client.query<{ id: string }>(
      `INSERT INTO job_results
         (job_id, version, schema_version, submitted_via, submitted_by,
          payload, payload_sha256)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
       RETURNING id`,
      [
        args.jobId,
        version,
        RESULT_SCHEMA_VERSION,
        args.submittedVia,
        args.submittedBy,
        JSON.stringify(value),
        digest,
      ],
    )
    const resultId = resultRows[0]?.id
    if (!resultId) {
      throw new JobError('Result insert returned no row.', 'invalid_state')
    }

    await client.query(
      `UPDATE jobs
          SET status = 'submitted', leased_by = NULL, leased_at = NULL,
              lease_expires_at = NULL, updated_at = now()
        WHERE id = $1`,
      [args.jobId],
    )

    await client.query(
      `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, detail)
       VALUES ($1, $2, 'job.result_submitted', 'job_result', $3, $4::jsonb)`,
      [
        args.submittedVia === 'manual' ? 'user' : 'worker',
        args.submittedBy,
        resultId,
        JSON.stringify({
          jobId: args.jobId,
          version,
          findings: value.findings.length,
          unanswered: value.unanswered.length,
          payloadSha256: digest,
        }),
      ],
    )

    return { jobId: args.jobId, resultId, version, payloadSha256: digest }
  })
}

// ---------------------------------------------------------------------------
// Failure
// ---------------------------------------------------------------------------

/**
 * Records a failed attempt and schedules a retry, or dead-letters the job.
 *
 * Backoff is exponential and capped. A permanently failing job stops consuming
 * worker time and becomes something an operator has to look at, which is the
 * correct end state — silence is not.
 */
export async function failJob(
  jobId: string,
  error: string,
  workerId = hermesWorkerId(),
): Promise<JobStatus> {
  const row = await sqlOne<{ status: JobStatus }>(
    `UPDATE jobs
        SET status = CASE WHEN attempts >= max_attempts THEN 'dead_letter' ELSE 'pending' END,
            last_error = $2,
            leased_by = NULL, leased_at = NULL, lease_expires_at = NULL,
            run_after = now() + make_interval(secs => least(power(4, attempts) * 30, 86400)::double precision),
            updated_at = now()
      WHERE id = $1
      RETURNING status`,
    [jobId, error.slice(0, 4000)],
  )
  if (!row) throw new JobError(`Job ${jobId} not found.`, 'not_found')

  await sql(
    `INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, detail)
     VALUES ('worker', $1, 'job.failed', 'job', $2, $3::jsonb)`,
    [workerId, jobId, JSON.stringify({ status: row.status })],
  )

  return row.status
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function getJob(jobId: string): Promise<JobRow | null> {
  return sqlOne<JobRow>(
    `SELECT id, kind, platform_id, status, priority, attempts, max_attempts,
            leased_by, lease_expires_at, last_error, created_at
       FROM jobs WHERE id = $1`,
    [jobId],
  )
}

export async function listJobs(
  status?: JobStatus,
  limit = 50,
): Promise<JobRow[]> {
  return sql<JobRow>(
    `SELECT id, kind, platform_id, status, priority, attempts, max_attempts,
            leased_by, lease_expires_at, last_error, created_at
       FROM jobs
      WHERE ($1::text IS NULL OR status = $1::text)
      ORDER BY created_at DESC
      LIMIT $2`,
    [status ?? null, Math.min(limit, 200)],
  )
}

export type JobResultRow = {
  id: string
  job_id: string
  version: number
  schema_version: string
  submitted_via: 'hermes_job' | 'manual'
  submitted_by: string
  payload: unknown
  payload_sha256: string
  accepted: boolean
  rejection_reason: string | null
  created_at: Date
}

export async function latestResult(jobId: string): Promise<JobResultRow | null> {
  return sqlOne<JobResultRow>(
    `SELECT * FROM job_results WHERE job_id = $1 ORDER BY version DESC LIMIT 1`,
    [jobId],
  )
}
