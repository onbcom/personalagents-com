/**
 * The Hermes bridge — two one-shot commands that move files.
 *
 * `hermes_job` is the processing mode where the PersonalAgents Hermes CEO
 * profile does the claim extraction. There is no Hermes API and this script does
 * not invent one: **it makes no model call, opens no Claude or ChatGPT session,
 * and does no reasoning.** The Hermes profile supplies all of that externally,
 * from a packet file, in a session a person drives. This script is the only
 * automated part of that loop, and all it does is lease a job into a file and
 * take a file back.
 *
 *   pnpm hermes lease [--report <uuid>] [--dir <path>]
 *       Leases one claim_extraction job, prepares its packet, and writes the
 *       packet plus a submission template as private (0600) files.
 *
 *   pnpm hermes submit <file>
 *       Reads one completed submission file and puts it through the same
 *       ingestResearchResult() the admin paste box uses.
 *
 * Three properties are deliberate:
 *
 *   **One job, then exit.** Not a daemon, not a poll loop. A background service
 *   holding leases is a service that can strand work when it dies, and it would
 *   need a supervisor this project has not authorised.
 *
 *   **The packet goes to a file, not to the terminal.** Files are 0600 in a 0700
 *   directory; the console gets counts and identifiers only. A tool that printed
 *   the packet would put private research text into shell history and any log
 *   that captures stdout, which is the leak the file mode exists to prevent.
 *
 *   **Submission uses the same ingestion path as the web form.** No second
 *   validator, no shortcut. A result arriving here is untrusted in exactly the
 *   way a form post is, and it is checked against the packet it claims to answer
 *   before anything is written. Nothing here approves or publishes: results are
 *   stored unaccepted, and each claim is reviewed one at a time afterwards.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { closePool } from '../src/lib/db'
import { hermesWorkerId } from '../src/lib/env'
import {
  BRIDGE_NOTICE,
  packetFileNames,
  summariseIngestOutcome,
  summarisePreparedPacket,
} from '../src/lib/research/bridge'
import {
  ProcessingError,
  ingestResearchResult,
  prepareNextReportPacket,
} from '../src/lib/research/processing'

const REPO_ROOT = path.resolve(import.meta.dirname, '..')
const DEFAULT_DIR = path.join(REPO_ROOT, '.hermes/packets')

const USAGE = [
  'Usage:',
  '  pnpm hermes lease [--report <uuid>] [--dir <path>]',
  '  pnpm hermes submit <file>',
  '',
  BRIDGE_NOTICE,
].join('\n')

function say(lines: string[]): void {
  process.stdout.write(lines.join('\n') + '\n')
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`)
  process.exitCode = 1
  throw new BridgeExit()
}

/** Thrown to unwind to the single exit point, so the pool is always closed. */
class BridgeExit extends Error {}

/** Reads `--name value` from argv. Returns null when absent. */
function flag(argv: string[], name: string): string | null {
  const index = argv.indexOf(`--${name}`)
  if (index === -1) return null
  const value = argv[index + 1]
  if (!value || value.startsWith('--')) fail(`--${name} needs a value.`)
  return value
}

// ---------------------------------------------------------------------------
// lease
// ---------------------------------------------------------------------------

async function lease(argv: string[]): Promise<void> {
  const reportId = flag(argv, 'report')
  const baseDir = flag(argv, 'dir') ?? DEFAULT_DIR

  const prepared = await prepareNextReportPacket({
    workerId: hermesWorkerId(),
    ...(reportId ? { reportId } : {}),
  })

  if (!prepared) {
    say([
      reportId
        ? `Report ${reportId} is not currently claimable — it is held by a live lease, ` +
          'out of attempts, or in a state that does not want work. Nothing was leased.'
        : 'No claim_extraction job is available. Nothing was leased.',
    ])
    return
  }

  // 0700: the packet is private research material, and a world-readable
  // directory would undo the file mode below on the next file written into it.
  const dir = path.join(baseDir, prepared.reportId)
  mkdirSync(dir, { recursive: true, mode: 0o700 })

  let existing: string[] = []
  try {
    existing = readdirSync(dir)
  } catch {
    // A directory that was just created and cannot be listed is not fatal: the
    // version simply starts at 1, and the digest in the name keeps it unique.
  }

  const names = packetFileNames({
    packetSha256: prepared.packetSha256,
    existingNames: existing,
  })

  const packetPath = path.join(dir, names.packetFile)
  const submissionPath = path.join(dir, names.submissionFile)

  writeFileSync(packetPath, JSON.stringify(prepared.packet, null, 2) + '\n', { mode: 0o600 })
  writeFileSync(submissionPath, prepared.submissionTemplate + '\n', { mode: 0o600 })

  say([
    ...summarisePreparedPacket(prepared, {
      packetPath,
      submissionPath,
      version: names.version,
    }),
    '',
    BRIDGE_NOTICE,
  ])
}

// ---------------------------------------------------------------------------
// submit
// ---------------------------------------------------------------------------

async function submit(argv: string[]): Promise<void> {
  const file = argv.find((arg) => !arg.startsWith('--'))
  if (!file) fail('submit needs the path to a completed submission file.\n\n' + USAGE)

  let raw: string
  try {
    raw = readFileSync(path.resolve(file), 'utf8')
  } catch (error) {
    fail(`${file} could not be read: ${error instanceof Error ? error.message : 'unknown'}.`)
  }

  let submission: unknown
  try {
    submission = JSON.parse(raw)
  } catch (error) {
    fail(
      `${file} is not valid JSON, so nothing was read from it: ` +
        `${error instanceof Error ? error.message : 'parse failed'}.`,
    )
  }

  // The envelope is required here for the same reason it is on the web form: a
  // bare result says nothing about which packet it answers, so one extracted
  // against a superseded packet would be indistinguishable from a current one.
  if (
    submission !== null &&
    typeof submission === 'object' &&
    !Array.isArray(submission) &&
    !('submissionVersion' in submission) &&
    'schemaVersion' in submission
  ) {
    fail(
      `${file} is a bare result, not a submission. Fill in the \`result\` object of the ` +
        'submission template the lease wrote, and submit that file instead.',
    )
  }

  try {
    const outcome = await ingestResearchResult({
      submission,
      submittedVia: 'hermes_job',
      submittedBy: hermesWorkerId(),
    })
    say([...summariseIngestOutcome(outcome), '', BRIDGE_NOTICE])
    if (outcome.outcome === 'repair_required') process.exitCode = 1
  } catch (error) {
    if (error instanceof ProcessingError) {
      const detail = error.detail?.length ? `\n${error.detail.join('\n')}` : ''
      fail(`Refused (${error.code}): ${error.message}${detail}`)
    }
    throw error
  }
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2)

  switch (command) {
    case 'lease':
      await lease(rest)
      break
    case 'submit':
      await submit(rest)
      break
    case undefined:
    case '--help':
    case '-h':
    case 'help':
      say([USAGE])
      break
    default:
      fail(`Unknown command "${command}".\n\n${USAGE}`)
  }
}

try {
  await main()
} catch (error) {
  if (!(error instanceof BridgeExit)) {
    process.stderr.write(
      `${error instanceof Error ? error.message : 'The bridge failed.'}\n`,
    )
    process.exitCode = 1
  }
} finally {
  // One shot: the pool is closed so the process exits instead of idling as a
  // service nobody asked for.
  await closePool()
}
