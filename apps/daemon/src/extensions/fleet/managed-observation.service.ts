import type { ManagedBinding, ManagedLaunch } from "@seatd/protocol/managed-pipes";
import { formatSeatId, parseSeatId } from "#kernel/seat-id.ts";
import type { Registration } from "./managed.port.ts";
import type { ManagedDeps, TaskStore } from "./task-store.port.ts";

/* What a managed launch has come to, by its seat's episode and by what its launcher recorded of itself. */

interface ObserveDeps {
  readonly features: { readonly seats: Pick<ManagedDeps["features"]["seats"], "liveRun"> };
  readonly episodes: Pick<ManagedDeps["episodes"], "get">;
  readonly io: Pick<ManagedDeps["io"], "registration" | "lastWords" | "bootId" | "program" | "facts"> & {
    readonly launchers: Pick<ManagedDeps["io"]["launchers"], "get" | "put">;
  };
}

type ObserveStore = Pick<TaskStore, "launch" | "saveLaunch">;

function save(store: ObserveStore, value: Registration): Registration {
  store.saveLaunch(value);
  if (value.receipt.restore === undefined) {
    return value;
  }
  // The store keeps an end of the restoring that came meanwhile.
  return store.launch(value.request.launchKey) ?? value;
}
function status(
  store: ObserveStore,
  record: Registration,
  state: ManagedLaunch["status"],
  reason?: string,
): Registration {
  // Whatever a launch comes to next is a new answer. Only `unstarted` below says that nothing was started.
  const { unstarted: _unstarted, ...receipt } = record.receipt;
  return save(store, {
    ...record,
    receipt: { ...receipt, status: state, ...(reason !== undefined && { reason }) },
  });
}
/**
 * A launch cut off where the daemon proved that nothing of it was started. One that comes back stays reserved, and
 * what brings lost sessions back starts it. Any other has failed, and the same launch asked again starts it.
 */
function unstarted(store: TaskStore, record: Registration, reason: string): Registration {
  if (record.receipt.restore !== undefined) {
    return status(store, record, "reserved");
  }
  return save(store, {
    ...record,
    receipt: { ...record.receipt, status: "failed", reason, unstarted: true },
  });
}
/**
 * An unstarted launch that is asked for again, reserved as it first was, so that it is started. If another launch
 * took its seat or its session meanwhile, it has failed for good and says so. Undefined for any other launch.
 */
function reservedAgain(store: TaskStore, record: Registration): Registration | undefined {
  const { reason: _reason, unstarted: isUnstarted, ...receipt } = record.receipt;
  if (isUnstarted !== true) {
    return;
  }
  const { seat, request } = record;
  const taker = store
    .openLaunches()
    .find((row) => row.seat === seat || row.request.session === request.session);
  if (taker !== undefined) {
    const { launchKey } = taker.request;
    return status(
      store,
      record,
      "failed",
      `launch ${launchKey} took seat ${seat} or session ${request.session} before this one was started. Retire ${launchKey}, or launch this under another seat and session`,
    );
  }
  return save(store, { ...record, receipt: { ...receipt, status: "reserved" } });
}
function liveEpisode(deps: Pick<ObserveDeps, "features">, record: Registration): boolean {
  const run = deps.features.seats.liveRun(record.seat);
  return run !== undefined && formatSeatId(run) === record.receipt.episode;
}
function offline(deps: ObserveDeps, store: ObserveStore, record: Registration): Registration {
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
  deps: Pick<ObserveDeps, "io">,
  record: Registration,
  state: ManagedLaunch["status"],
): string | undefined {
  if (state === "exited") {
    return deps.io.lastWords(record);
  }
  return undefined;
}
/** Only the daemon's pre-exec registration can establish a scoped receiver. Never mint one on reconnect. */
function bindingOf(
  deps: Pick<ObserveDeps, "io">,
  record: Registration,
  generation: number,
): ManagedBinding | undefined {
  if (record.request.scoped !== true) {
    return;
  }
  const { io } = deps;
  const held = io.launchers.get(record.seat);
  if (
    held?.managedSource !== record.source ||
    JSON.stringify(held.realmPolicy?.grants ?? []) !==
      JSON.stringify(record.request.realmPolicy?.grants ?? []) ||
    held.scope !== record.scope ||
    held.launcherPid !== record.pid ||
    held.launcherStart !== record.start ||
    held.lineage === undefined ||
    held.lineage.boot !== (io.bootId() ?? null) ||
    held.generation !== generation
  ) {
    throw new Error("scoped launcher binding unavailable");
  }
  if (held.childPid === null) {
    const program = io.program(record);
    if (program?.pid === undefined) {
      return;
    }
    const life = io.facts.identity(program.pid);
    if (
      life.kind !== "known" ||
      life.value.parent !== held.launcherPid ||
      life.value.start !== program.start
    ) {
      return;
    }
    io.launchers.put({ ...held, childPid: program.pid, childStart: life.value.start });
  }
  const { launch, realm, child } = held.lineage;
  return { launch, realm: { ...realm }, child, generation };
}

function observe(deps: ObserveDeps, store: ObserveStore, record: Registration): Registration {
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
  return updateRegistration(deps, store, record, seen);
}

function ensureBinding(original: ManagedBinding | undefined, binding: ManagedBinding | undefined): void {
  if (binding && original && JSON.stringify(original) !== JSON.stringify(binding)) {
    throw new Error("scoped launcher binding changed");
  }
}
function updateRegistration(
  deps: ObserveDeps,
  store: ObserveStore,
  record: Registration,
  seen: NonNullable<ReturnType<ManagedDeps["io"]["registration"]>>,
): Registration {
  const { receipt } = record;
  if (seen.child < (receipt.child ?? 0) || seen.generation < (receipt.generation ?? 0)) {
    throw new Error("managed generation regressed");
  }
  let state = stateOf(seen);
  let binding: ManagedBinding | undefined;
  if (state === "ready") {
    binding = bindingOf(deps, record, seen.generation);
  }
  if (record.request.scoped === true && state === "ready" && binding === undefined) {
    state = "registered";
  }
  const unchanged =
    receipt.status === state && receipt.child === seen.child && receipt.generation === seen.generation;
  ensureBinding(receipt.binding, binding);
  if (unchanged && (binding === undefined || receipt.binding !== undefined)) {
    return record;
  }
  const { binding: _binding, ...base } = receipt;
  const reason = receipt.reason ?? endedBecause(deps, record, state);
  return save(store, {
    ...record,
    receipt: {
      ...base,
      ...(binding !== undefined && { binding }),
      child: seen.child,
      generation: seen.generation,
      status: state,
      ...(reason !== undefined && { reason }),
    },
  });
}

export type { ObserveDeps, ObserveStore };
export { liveEpisode, observe, reservedAgain, save, status, unstarted };
