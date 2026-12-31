import type { StreamCapability } from "@seatd/program/capabilities";
import type { ObserveStreamOptions, StreamCursorRecord, StreamPollBatch } from "./stream-observer.types.ts";

function timerOf(capability: StreamCapability): { readonly eventKind: string; readonly intervalMs: number } {
  const { events, intervalMs } = capability;
  const [eventKind] = events;
  if (eventKind === undefined || intervalMs === undefined) {
    throw new Error(`Timer stream ${capability.id} needs one event and intervalMs`);
  }
  return { eventKind, intervalMs };
}

/** When the next tick is due. A timer that was never polled is due now, to set its anchor. */
function nextTimerDueMs(capability: StreamCapability, saved: StreamCursorRecord | undefined): number {
  if (saved === undefined) {
    return 0;
  }
  return Number(saved.watch) + timerOf(capability).intervalMs;
}

/**
 * The cursor counts the ticks and `watch` holds the time the last one was due, so a restarted coordinator goes on
 * counting. Intervals that passed unpolled give one tick, not a burst.
 */
function pollTimerStream(options: ObserveStreamOptions): StreamPollBatch {
  const { run, capability, store } = options;
  const { id: capId, source } = capability;
  const { eventKind, intervalMs } = timerOf(capability);
  const now = Date.now();
  const saved = store.readStreamCursor(run, capId);
  if (saved === undefined) {
    return { observations: [], cursorUpdate: { run, capId, source, watch: String(now), cursor: 0 } };
  }
  const due = nextTimerDueMs(capability, saved);
  if (now < due) {
    return { observations: [] };
  }
  let anchor = due;
  if (now >= due + intervalMs) {
    anchor = now;
  }
  const watch = String(anchor);
  const cursor = saved.cursor + 1;
  return {
    observations: [
      { kind: "event", capId, source, watch, cursor, eventKind, payload: { tick: cursor, at: now } },
    ],
    cursorUpdate: { run, capId, source, watch, cursor },
  };
}

export { nextTimerDueMs, pollTimerStream };
