/**
 * How an alert state reads to the person who has to act on it.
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
