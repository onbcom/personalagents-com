/**
 * What this surface says to the person who has to act on it.
 *
 * Kept out of the page files because both the queue and the detail screen say
 * the same thing about the same state, and two copies of this map is how they
 * start disagreeing. Phrased as what happened rather than as a state name:
 * "nobody was told" is the fact an operator needs, and 'failed' on its own is
 * ambiguous about whether the request or the alert failed.
 */
export const ALERT_LABEL: Record<string, string> = {
  not_requested: 'No alert owed',
  pending: 'Not yet announced',
  sending: 'Sending now',
  sent: 'Owner alerted',
  failed: 'Alert failed — nobody was told',
  not_configured: 'No alert address configured — nobody was told',
}

/** The states where a person is waiting and no human has been notified. */
export function needsAttention(state: string): boolean {
  return state === 'pending' || state === 'failed' || state === 'not_configured'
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
