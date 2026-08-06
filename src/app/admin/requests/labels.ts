/**
 * What this surface says to the person who has to act on it.
 *
 * Kept out of the page files because both the queue and the detail screen say
 * the same thing about the same request, and two copies of this is how they
 * start disagreeing. Phrased as what happened rather than as a state name:
 * "nobody was told" is the fact an operator needs, and 'failed' on its own is
 * ambiguous about whether the request or the alert failed.
 *
 * Every answer here is a function of the ROW, not of `owner_alert_state` alone.
 * That distinction is the whole reason this file has logic in it rather than a
 * map: 'sending' is a lease, not an event. It is true that an attempt claimed
 * the row and false that anything is happening, and a lookup keyed on the state
 * string cannot say both. A row left 'sending' by an invocation killed mid-send
 * — the exact case `OWNER_ALERT_LEASE_SECONDS` exists for — read as "Sending
 * now", was not counted among those with nobody notified, and was not coloured
 * red. Nothing sweeps this table: the only retry is an operator clicking, and
 * the only thing that prompts the click is this queue. So a state map that
 * cannot see an expired lease is a visitor waiting forever with no human ever
 * told.
 *
 * `ownerAlertAttemptIsLive` is the service's own predicate, and the same window
 * the claiming SQL honours. Re-deriving the lease here would be a second copy
 * free to drift from the rule that actually decides what a retry will do.
 */
import {
  MAX_OWNER_ALERT_ATTEMPTS,
  ownerAlertAttemptIsLive,
  type ImplementationRequest,
  type OwnerAlertState,
} from '@/lib/consultations/requests'

/** Just enough of a request to say what became of its alert. */
export type AlertStatus = Pick<
  ImplementationRequest,
  'ownerAlertState' | 'ownerAlertAttempts' | 'ownerAlertLastAttemptAt'
>

/**
 * The states that mean the same thing however long ago they were written.
 *
 * 'sending' is here for the live case only; the expired case is not a state, it
 * is a state plus a clock, and `alertLabel` is what knows the difference.
 */
const ALERT_LABEL: Record<OwnerAlertState, string> = {
  not_requested: 'No alert owed',
  pending: 'Not yet announced',
  sending: 'Sending now',
  sent: 'Owner alerted',
  failed: 'Alert failed — nobody was told',
  not_configured: 'No alert address configured — nobody was told',
}

/**
 * A claim nobody came back from.
 *
 * Says "nobody was told" in the same words the other unannounced states use,
 * because that is the fact, and reads as stalled rather than as failed because
 * no attempt was ever observed to fail — it simply never returned.
 */
const STALLED_LABEL = 'Alert stalled mid-send — nobody was told'

function attemptIsLive(request: AlertStatus, now?: Date): boolean {
  return ownerAlertAttemptIsLive(request.ownerAlertState, request.ownerAlertLastAttemptAt, now)
}

/** What happened to this request's alert, in words an operator can act on. */
export function alertLabel(request: AlertStatus, now?: Date): string {
  if (request.ownerAlertState === 'sending' && !attemptIsLive(request, now)) return STALLED_LABEL
  return ALERT_LABEL[request.ownerAlertState] ?? request.ownerAlertState
}

/**
 * Whether a person is waiting and no human has been notified.
 *
 * This is the single predicate that decides whether a waiting visitor is
 * surfaced to a human at all — it drives both the red flag on a row and the
 * "N with nobody notified" count in the queue heading. A state omitted here is
 * a person nobody ever hears about, so it is asserted in tests rather than left
 * to review.
 */
export function needsAttention(request: AlertStatus, now?: Date): boolean {
  const state = request.ownerAlertState
  if (state === 'pending' || state === 'failed' || state === 'not_configured') return true
  // A claim that outlived its lease announced nothing and is announcing nothing.
  return state === 'sending' && !attemptIsLive(request, now)
}

/**
 * What the detail screen may tell an operator, and whether it may offer a retry.
 *
 * Deliberately the same ordering `explainFromCurrentState` uses to decide what a
 * retry actually RETURNS — announced, then live attempt, then the attempt bound.
 * The two are derived independently from one row, and when they disagreed, they
 * disagreed exactly here: the page said every attempt had been used and the
 * action said one was in flight, about the same row, at the same moment. Keeping
 * the order written down in both places is what makes that a test rather than a
 * coincidence.
 *
 * A retry button is not neutral: it is this page telling an operator that
 * retrying is the reasonable next move. For a row a human has already been told
 * about, one whose attempt is running right now, and one that has no attempts
 * left, it is not.
 */
export type AlertNotice = 'announced' | 'in_flight' | 'exhausted' | 'retry'

export function alertNotice(request: AlertStatus, now?: Date): AlertNotice {
  if (request.ownerAlertState === 'sent') return 'announced'
  if (attemptIsLive(request, now)) return 'in_flight'
  if (request.ownerAlertAttempts >= MAX_OWNER_ALERT_ATTEMPTS) return 'exhausted'
  return 'retry'
}

/**
 * What the operator is told when the queue cannot be read — and what the log gets.
 *
 * Saying the queue is unreadable matters: an empty list and an unread list look
 * identical on screen, and the second is the one where somebody is waiting and
 * nobody knows. Saying it in the driver's own words does not. A connection error
 * names the host, the database, and the role it tried to authenticate as, and
 * none of that helps the person reading this screen do anything. The operator
 * gets the fact; the log gets the detail.
 */
export function reportQueueReadFailure(error: unknown): string {
  console.error('[admin] assistance request queue read failed', error)
  return (
    'The queue could not be read, so this is not an empty queue — it is an unknown one. ' +
    'The reason is in the server log.'
  )
}
