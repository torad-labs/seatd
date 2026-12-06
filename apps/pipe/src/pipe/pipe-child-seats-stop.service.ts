import { err as errOf, type Result } from "@seatd/protocol/protocol-result";
import type { ObservedExit } from "@seatd/protocol/verb-kill-episode";
import { parseStopSeatRequest, stopTaskAckLine, stopTaskErrorLine } from "./pipe-child-seats.policy.ts";
import type { WatcherState } from "./pipe-child-seats.types.ts";
import { endTaskByAnswer } from "./pipe-child-seats-end.service.ts";
import { describeError } from "./pipe-relay-framing.policy.ts";

/*
 * Desktop's `stop_task` for a child seat, sent to the daemon as a Stop of that exact episode. Delivery is acknowledged
 * to Desktop; what ends the task is an exit, which the daemon's answer carries when it saw one.
 */

async function stopChildSeat(
  state: WatcherState,
  stop: { readonly requestId: string; readonly seat: string },
): Promise<void> {
  const entry = state.active.get(stop.seat);
  if (state.isStopped || entry?.episodeId === undefined) {
    state.stdout.insertLine(
      stopTaskErrorLine(stop.requestId, "Child seat invocation could not be identified; nothing was stopped"),
    );
    return;
  }
  const client = state.source.client();
  if (client === undefined) {
    const reason = "seatd daemon is unavailable";
    state.onError?.(`seatd-pipe: failed to stop child seat ${stop.seat}: ${reason}`);
    state.stdout.insertLine(
      stopTaskErrorLine(stop.requestId, `Failed to stop child seat ${stop.seat}: ${reason}`),
    );
    return;
  }
  let outcome: Result<ObservedExit | undefined, string>;
  state.stopsInFlight.set(stop.seat, (state.stopsInFlight.get(stop.seat) ?? 0) + 1);
  try {
    outcome = await client.killEpisode(entry.episodeId);
  } catch (error: unknown) {
    outcome = errOf(describeError(error));
  } finally {
    releaseStopInFlight(state, stop.seat);
  }
  if (!outcome.ok) {
    state.onError?.(`seatd-pipe: failed to stop child seat ${stop.seat}: ${outcome.error}`);
    state.stdout.insertLine(
      stopTaskErrorLine(stop.requestId, `Failed to stop child seat ${stop.seat}: ${outcome.error}`),
    );
    return;
  }
  state.stdout.insertLine(stopTaskAckLine(stop.requestId));
  endTaskByAnswer(state, { key: stop.seat, exit: outcome.value });
}

function releaseStopInFlight(state: WatcherState, key: string): void {
  const remaining = (state.stopsInFlight.get(key) ?? 1) - 1;
  if (remaining > 0) {
    state.stopsInFlight.set(key, remaining);
  } else {
    state.stopsInFlight.delete(key);
  }
}

function interceptStopSeat(state: WatcherState, line: string): boolean {
  const stop = parseStopSeatRequest(line);
  if (stop === undefined) {
    return false;
  }
  void stopChildSeat(state, stop).catch((error: unknown) => {
    state.onError?.(`seatd-pipe: failed to stop child seat ${stop.seat}: ${describeError(error)}`);
  });
  return true;
}

export { interceptStopSeat };
