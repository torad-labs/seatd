/*
 * How long the seat reader leaves a seat unread after its files held the reader up (seat-reader.adapter.ts): a
 * first pause, doubled each time it happens again, up to the longest, so a seat whose files never answer costs the
 * reader one stuck read every so often, and a seat that recovers is read again within the pause it was given.
 */

/** The first pause. */
const FIRST_PAUSE_MS = 30_000;
/** The longest pause, however often the seat's files held the reader up. */
const MOST_PAUSE_MS = 600_000;

interface Pause {
  /** Until when the seat is not read, by the monotonic clock. */
  readonly until: number;
  readonly pauseMs: number;
}

/** The pause a seat is given now, after the one it was given last, if any. */
function nextPause(before: Pause | undefined, now: number): Pause {
  let pauseMs = FIRST_PAUSE_MS;
  if (before !== undefined) {
    pauseMs = Math.min(MOST_PAUSE_MS, before.pauseMs * 2);
  }
  return { until: now + pauseMs, pauseMs };
}

function isPausedAt(pause: Pause | undefined, now: number): boolean {
  return pause !== undefined && now < pause.until;
}

export { isPausedAt, nextPause, type Pause };
