import type { ManagedLaunch } from "@seatd/protocol/managed-pipes";
import type { ProcessSpec, SeatLauncher } from "#features/seats/seat-launcher.port.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { formatSeatId, parseSeatId } from "#kernel/seat-id.ts";
import type { Registration } from "./managed.port.ts";
import { spawnRequest } from "./managed-reservation.service.ts";
import type { ManagedDeps, TaskStore } from "./task-store.port.ts";

function failureName(error: unknown): string {
  if (error instanceof Error) {
    return error.name;
  }
  return "unknown";
}
function save(store: TaskStore, value: Registration): Registration {
  store.saveLaunch(value);
  return value;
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
function bind(store: TaskStore, record: Registration, episode: EpisodeId, deps: ManagedDeps): Registration {
  const row = deps.episodes.get(episode);
  if (row === undefined || row.scope !== record.scope || row.pid !== record.pid) {
    throw new Error("unproven managed registration");
  }
  const origin = formatSeatId(row.pipeOrigin ?? row.id);
  const adoptedId = formatSeatId(row.id);
  if (record.receipt.origin !== undefined && record.receipt.origin !== origin) {
    throw new Error("unrelated pipe adoption");
  }
  return store.transaction(() => {
    const previous = record.receipt.episode;
    if (previous !== undefined && previous !== adoptedId) {
      const claimed = store.active(previous);
      if (claimed !== undefined) {
        store.save(
          { ...claimed, seatId: adoptedId, deliverySeatId: claimed.deliverySeatId ?? previous },
          "claimed",
        );
      }
    }
    return save(store, { ...record, receipt: { ...record.receipt, episode: adoptedId, origin } });
  });
}
function startLauncher(deps: ManagedDeps, store: TaskStore, record: Registration, spec: ProcessSpec): void {
  const { pipes } = deps.features.seats;
  const { seat } = record;
  const { token } = spec.owner;
  if (spec.scope === undefined) {
    throw new Error("managed launch requires containment");
  }
  // The irreversible boundary. Once a scope is recorded, recovery observes it; it never spawns again.
  const scoped = save(store, { ...record, scope: spec.scope.scope });
  const { pid, exited } = deps.io.start(scoped, spec);
  const life = deps.io.facts.identity(pid);
  const reported = pipes.report(seat, { token, event: { kind: "started", pid } });
  void exited.then(
    (code: number) => {
      pipes.report(seat, { token, event: { kind: "exited", exit: { code, signal: undefined } } });
    },
    (error: unknown) =>
      deps.io.logger.warn("managed launcher exit unavailable", {
        seat,
        kind: failureName(error),
      }),
  );
  if (!reported.ok) {
    throw new Error("managed registration refused");
  }
  save(store, { ...scoped, pid, ...(life.kind === "known" && { start: life.value.start }) });
}
function controlledLaunch(deps: ManagedDeps, store: TaskStore, record: Registration): SeatLauncher {
  const { pipes } = deps.features.seats;
  const launch = pipes.launch();
  return {
    spawn(spec: ProcessSpec): ReturnType<SeatLauncher["spawn"]> {
      const started = launch.external.launcher.spawn(spec);
      try {
        startLauncher(deps, store, record, spec);
      } catch (error) {
        deps.io.logger.warn("managed launcher start failed", {
          seat: record.seat,
          kind: failureName(error),
        });
        pipes.report(record.seat, {
          token: spec.owner.token,
          event: { kind: "failed", reason: "managed launcher start failed" },
        });
      }
      return started;
    },
  };
}
async function start(deps: ManagedDeps, store: TaskStore, record: Registration): Promise<Registration> {
  try {
    deps.io.prepare(record);
  } catch (error) {
    return status(store, record, "failed", `workspace unavailable: ${failureName(error)}`);
  }
  const launched = await deps.features.seats.spawn(spawnRequest(record, deps), {
    launcher: controlledLaunch(deps, store, record),
  });
  const saved = store.launch(record.request.launchKey) ?? record;
  if (!launched.ok || launched.value.episode === undefined) {
    if (saved.pid !== undefined) {
      return status(store, saved, "retiring");
    }
    if (!launched.ok) {
      return status(store, saved, "failed", launched.error.kind);
    }
    return status(store, saved, "failed", "missing episode");
  }
  return bind(store, saved, launched.value.episode, deps);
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
    return status(store, record, "exited");
  }
  if (receipt.status === "ready") {
    return status(store, record, "registered");
  }
  return record;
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
  let state: ManagedLaunch["status"] = "registered";
  if (seen.hasEnded) {
    state = "exited";
  } else if (seen.isReady) {
    state = "ready";
  }
  if (receipt.status === state && receipt.child === seen.child && receipt.generation === seen.generation) {
    return record;
  }
  return save(store, {
    ...record,
    receipt: { ...receipt, child: seen.child, generation: seen.generation, status: state },
  });
}

function continues(deps: ManagedDeps, record: Registration, pid: number): boolean {
  const previous = deps.episodes.latestOf(record.seat);
  if (record.receipt.origin === undefined) {
    return true;
  }
  return (
    previous !== undefined &&
    formatSeatId(previous.pipeOrigin ?? previous.id) === record.receipt.origin &&
    previous.scope === record.scope &&
    previous.pid === pid
  );
}
async function adopt(deps: ManagedDeps, store: TaskStore, record: Registration): Promise<Registration> {
  const {
    features: { seats },
    io,
  } = deps;
  const { receipt, scope, seat } = record;
  if (scope === undefined) {
    return status(store, record, "failed", "interrupted before launch");
  }
  const pid = record.pid ?? io.launcherPid(receipt.directory);
  if (pid === undefined) {
    return record;
  }
  const life = io.facts.identity(pid);
  if (
    life.kind === "absent" ||
    (life.kind === "known" && record.start !== undefined && record.start !== life.value.start)
  ) {
    if (receipt.episode === undefined) {
      return await retire(deps, store, record);
    }
    return status(store, record, "exited");
  }
  if (
    life.kind !== "known" ||
    io.membership.membership({ id: scope, leader: pid }, pid) !== "inside" ||
    !continues(deps, record, pid)
  ) {
    return record;
  }
  const token = io.credential(receipt.directory);
  // The PID commit may have failed after a successful pipe report, without a daemon restart.
  const held = seats.liveRun(seat);
  if (held !== undefined && seats.pipes.holds({ seat, pid, scope, token })) {
    return bind(store, { ...record, pid, start: life.value.start }, held, deps);
  }
  const adopted = await seats.pipes.adopt({ seat, pid, scope, token, requester: record.owner });
  if (!adopted.ok) {
    return record;
  }
  const result = await seats.spawn(spawnRequest(record, deps), adopted.value.external);
  if (!result.ok || result.value.episode === undefined) {
    return record;
  }
  return bind(store, { ...record, pid, start: life.value.start }, result.value.episode, deps);
}
async function retire(deps: ManagedDeps, store: TaskStore, record: Registration): Promise<Registration> {
  if (record.receipt.status === "settled") {
    return record;
  }
  const pending = status(store, record, "retiring");
  const { seats } = deps.features;
  // Check and dispatch in the same turn. killEpisode deliberately refuses session scopes; the
  // ordinary seat machine handles those and retains its captured runtime throughout scope cleanup.
  if (liveEpisode(deps, pending)) {
    await seats.kill(record.seat);
  }
  const summary = seats.summary(record.seat);
  if (
    summary !== undefined &&
    record.receipt.episode !== undefined &&
    summary.id === record.receipt.episode &&
    (!summary.hasExited || summary.scope !== undefined)
  ) {
    return pending;
  }
  if (record.scope !== undefined && (await deps.io.scopes.stop(record.scope)) === "failed") {
    return pending;
  }
  const latest = store.launch(record.request.launchKey) ?? pending;
  // A crash after saving the PID but before episode binding leaves no episode the
  // coordinator could retire. Only a completed scope stop releases that reservation.
  if (latest.receipt.episode === undefined) {
    return status(store, latest, "failed", "launcher exited before episode registration");
  }
  return status(store, latest, "settled");
}
function current(deps: ManagedDeps, store: TaskStore, record: Registration): Promise<Registration> {
  if (
    record.receipt.status === "retiring" ||
    (record.receipt.status === "exited" && record.receipt.episode === undefined)
  ) {
    return retire(deps, store, record);
  }
  if (
    record.receipt.status === "failed" ||
    record.receipt.status === "settled" ||
    record.receipt.status === "exited" ||
    liveEpisode(deps, record)
  ) {
    return Promise.resolve(observe(deps, store, record));
  }
  return adopt(deps, store, record).then((value: Registration) => observe(deps, store, value));
}

export { current, liveEpisode, observe, retire, start };
