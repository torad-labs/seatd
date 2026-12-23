import type { ManagedLaunch } from "@seatd/protocol/managed-pipes";
import { formatSeatId, parseSeatId } from "#kernel/seat-id.ts";
import type { Registration } from "./managed.port.ts";
import type { ManagedDeps, TaskStore } from "./task-store.port.ts";

/* What a managed launch has come to, by its seat's episode and by what its launcher recorded of itself. */

function save(store: TaskStore, value: Registration): Registration {
  store.saveLaunch(value);
  if (value.receipt.restore === undefined) {
    return value;
  }
  // The store keeps an end of the restoring that came meanwhile.
  return store.launch(value.request.launchKey) ?? value;
}
function status(
  store: TaskStore,
  record: Registration,
  state: ManagedLaunch["status"],
  reason?: string,
): Registration {
  return save(store, {
    ...record,
    receipt: { ...record.receipt, status: state, ...(reason !== undefined && { reason }) },
  });
}
function liveEpisode(deps: ManagedDeps, record: Registration): boolean {
  const run = deps.features.seats.liveRun(record.seat);
  return run !== undefined && formatSeatId(run) === record.receipt.episode;
}
function offline(deps: ManagedDeps, store: TaskStore, record: Registration): Registration {
  const { receipt } = record;
  // A prior daemon's truncated episode is not evidence the process has exited.
  const id = parseSeatId(receipt.episode ?? "");
  if (id === undefined) {
    return record;
  }
  const episode = deps.episodes.get(id);
  if (
    episode?.terminal !== undefined &&
    (episode.terminal.reason !== "faultTruncated" || episode.terminal.exit !== undefined)
  ) {
    return status(store, record, "exited", deps.io.lastWords(record));
  }
  if (receipt.status === "ready") {
    return status(store, record, "registered");
  }
  return record;
}
/** A launch's state by what its launcher recorded of itself. */
function stateOf(seen: { readonly isReady: boolean; readonly hasEnded: boolean }): ManagedLaunch["status"] {
  if (seen.hasEnded) {
    return "exited";
  }
  if (seen.isReady) {
    return "ready";
  }
  return "registered";
}
function endedBecause(
  deps: ManagedDeps,
  record: Registration,
  state: ManagedLaunch["status"],
): string | undefined {
  if (state === "exited") {
    return deps.io.lastWords(record);
  }
  return undefined;
}
function observe(deps: ManagedDeps, store: TaskStore, record: Registration): Registration {
  const { receipt } = record;
  if (receipt.status === "settled" || receipt.status === "failed" || receipt.status === "retiring") {
    return record;
  }
  const seen = deps.io.registration(record);
  if (!liveEpisode(deps, record)) {
    return offline(deps, store, record);
  }
  if (seen === undefined) {
    if (receipt.status === "reserved") {
      return record;
    }
    return status(store, record, "reserved");
  }
  if (seen.child < (receipt.child ?? 0) || seen.generation < (receipt.generation ?? 0)) {
    throw new Error("managed generation regressed");
  }
  const state = stateOf(seen);
  if (receipt.status === state && receipt.child === seen.child && receipt.generation === seen.generation) {
    return record;
  }
  const reason = receipt.reason ?? endedBecause(deps, record, state);
  return save(store, {
    ...record,
    receipt: {
      ...receipt,
      child: seen.child,
      generation: seen.generation,
      status: state,
      ...(reason !== undefined && { reason }),
    },
  });
}

export { liveEpisode, observe, save, status };
