import { err as errOf, type Result } from "@seatd/protocol/protocol-result";
import type { ObservedExit } from "@seatd/protocol/verb-kill-episode";
import { parseStopSeatRequest, stopTaskAckLine, stopTaskErrorLine } from "./pipe-child-seats.policy.ts";
import type { ChildSeatClient, EpisodeStop, WatcherState } from "./pipe-child-seats.types.ts";
import { endTaskByAnswer } from "./pipe-child-seats-end.service.ts";
import { describeError } from "./pipe-relay-framing.policy.ts";

/*
 * Desktop's `stop_task` for a child seat, sent to the daemon as a Stop of that exact episode. Delivery is acknowledged
 * to Desktop; what ends the task is an exit, which the daemon's answer carries when it saw one. A Stop pressed while
 * the daemon is away is held and sent once it is back: it names one episode, so it can never reach another seat.
 */

const AWAY = "seatd is not there";

function stopChildSeat(
  state: WatcherState,
  { requestId, seat }: { readonly requestId: string; readonly seat: string },
): void {
  const episodeId = state.active.get(seat)?.episodeId;
  if (state.isStopped || episodeId === undefined) {
    state.stdout.insertLine(
      stopTaskErrorLine(requestId, "Child seat invocation could not be identified; nothing was stopped"),
    );
    return;
  }
  const stop = { requestId, seat, episodeId };
  const client = state.source.client();
  if (client === undefined) {
    holdStop(state, stop);
  } else {
    sendStop(state, client, stop);
  }
}

function holdStop(state: WatcherState, stop: EpisodeStop): void {
  if (state.isStopped || state.source.isDone) {
    refuseStop(state, stop, AWAY);
  } else {
    state.heldStops.push(stop);
  }
}

/** Sends the Stops held while seatd was away. The roster was just read: a seat it no longer lists needs no Stop. */
function sendHeldStops(state: WatcherState, client: ChildSeatClient): void {
  for (const stop of state.heldStops.splice(0)) {
    if (state.active.has(stop.seat)) {
      sendStop(state, client, stop);
    } else {
      state.stdout.insertLine(stopTaskAckLine(stop.requestId));
    }
  }
}

/** Answers the Stops still held, once seatd will not be back for them. */
function refuseHeldStops(state: WatcherState): void {
  for (const stop of state.heldStops.splice(0)) {
    refuseStop(state, stop, AWAY);
  }
}

function refuseStop(state: WatcherState, { requestId, seat }: EpisodeStop, reason: string): void {
  state.onError?.(`seatd-pipe: failed to stop child seat ${seat}: ${reason}`);
  state.stdout.insertLine(stopTaskErrorLine(requestId, `Failed to stop child seat ${seat}: ${reason}`));
}

function sendStop(state: WatcherState, client: ChildSeatClient, stop: EpisodeStop): void {
  void deliverStop(state, client, stop).catch((error: unknown) => {
    state.onError?.(`seatd-pipe: failed to stop child seat ${stop.seat}: ${describeError(error)}`);
  });
}

async function deliverStop(state: WatcherState, client: ChildSeatClient, stop: EpisodeStop): Promise<void> {
  const { requestId, seat, episodeId } = stop;
  let outcome: Result<ObservedExit | undefined, string>;
  state.stopsInFlight.set(seat, (state.stopsInFlight.get(seat) ?? 0) + 1);
  try {
    outcome = await client.killEpisode(episodeId);
  } catch (error: unknown) {
    outcome = errOf(describeError(error));
  } finally {
    releaseStopInFlight(state, seat);
  }
  if (!outcome.ok) {
    refuseStop(state, stop, outcome.error);
    return;
  }
  state.stdout.insertLine(stopTaskAckLine(requestId));
  endTaskByAnswer(state, { key: seat, exit: outcome.value });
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
  stopChildSeat(state, stop);
  return true;
}

export { interceptStopSeat, refuseHeldStops, sendHeldStops };
