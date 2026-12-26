import type { ProcessSpec, SeatLauncher } from "#features/seats/seat-launcher.port.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import type { Registration } from "./managed.port.ts";
import { isOfEarlierBoot } from "./managed-loss.service.ts";
import { liveEpisode, observe, save, status } from "./managed-observation.service.ts";
import { spawnRequest } from "./managed-reservation.service.ts";
import { entering } from "./managed-restore.service.ts";
import { endingTerminal, endTerminal, hasTerminal } from "./managed-terminal.service.ts";
import type { ManagedDeps, TaskStore } from "./task-store.port.ts";

/** What starts and follows sessions, and says when one of them has ended. */
interface LaunchDeps extends ManagedDeps {
  onEnded(launchKey: string): void;
}

function failureName(error: unknown): string {
  if (error instanceof Error) {
    return error.name;
  }
  return "unknown";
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
      const held = claimed && store.get(claimed.id, claimed.attempt);
      if (held !== undefined) {
        const { task, revision } = held;
        store.save(
          { ...task, seatId: adoptedId, deliverySeatId: task.deliverySeatId ?? previous },
          "claimed",
          { revision },
        );
      }
    }
    return save(store, { ...record, receipt: { ...record.receipt, episode: adoptedId, origin } });
  });
}
/** Starts the launcher. One that comes back and could not even be started has used up no start. */
function startOf(
  deps: ManagedDeps,
  store: TaskStore,
  {
    record,
    scoped,
    spec,
  }: { readonly record: Registration; readonly scoped: Registration; readonly spec: ProcessSpec },
): ReturnType<ManagedDeps["io"]["start"]> {
  try {
    return deps.io.start(scoped, spec);
  } catch (error) {
    if (record.receipt.restore !== undefined) {
      save(store, record);
    }
    throw error;
  }
}
function startLauncher(deps: ManagedDeps, store: TaskStore, record: Registration, spec: ProcessSpec): void {
  const { pipes } = deps.features.seats;
  const { seat } = record;
  const { token } = spec.owner;
  if (spec.scope === undefined) {
    throw new Error("managed launch requires containment");
  }
  // The irreversible boundary. Once a scope is recorded, recovery observes it; it never spawns again.
  const scoped = save(store, entering(deps, store, { record, scope: spec.scope.scope }));
  const { pid, exited } = startOf(deps, store, { record, scoped, spec });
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
async function start(deps: LaunchDeps, store: TaskStore, asked: Registration): Promise<Registration> {
  const adapter = deps.io.adapterOf(asked);
  if (adapter === undefined) {
    const [program] = asked.request.template.argv;
    return status(store, asked, "failed", `no harness profile names a pipeAdapter for ${program}`);
  }
  const record = { ...asked, adapter };
  // The launcher's scope is this daemon's to place. A terminal beside it is a seat the launcher asks for itself.
  const problem = await deps.io.launcherProblem({
    hasGroupedTerminal: record.request.group !== undefined && hasTerminal(record),
    isRestored: record.request.restore === true,
  });
  if (problem !== undefined) {
    return status(store, record, "failed", problem);
  }
  try {
    deps.io.prepare(record);
  } catch (error) {
    return status(store, record, "failed", `workspace unavailable: ${failureName(error)}`);
  }
  const launched = await deps.features.seats.spawn(spawnRequest(record, deps), {
    external: { launcher: endingTerminal(deps, record, controlledLaunch(deps, store, record)) },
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
/** How long a launcher that a daemon was starting as it died may take to say that it is there. */
const BEGIN_MS = 10_000;
/** A launch whose launcher has not said which process it is. One that comes back is given up once that takes too long. */
function unbegun(deps: ManagedDeps, store: TaskStore, record: Registration): Registration {
  const age = deps.now() - (record.run?.at ?? 0);
  if (record.receipt.restore === undefined || (age >= 0 && age <= BEGIN_MS)) {
    return record;
  }
  return status(store, record, "failed", "seatd stopped while it was being started");
}
async function adopt(deps: LaunchDeps, store: TaskStore, record: Registration): Promise<Registration> {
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
    return unbegun(deps, store, record);
  }
  const life = io.facts.identity(pid);
  if (
    life.kind === "absent" ||
    (life.kind === "known" && record.start !== undefined && record.start !== life.value.start)
  ) {
    if (receipt.episode === undefined) {
      return await retire(deps, store, record);
    }
    return status(store, record, "exited", deps.io.lastWords(record));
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
  const { external } = adopted.value;
  const result = await seats.spawn(spawnRequest(record, deps), {
    external: { ...external, launcher: endingTerminal(deps, record, external.launcher) },
  });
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
  const hasEnded = await endTerminal(deps, record);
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
  if (!hasEnded) {
    return pending;
  }
  if (record.scope !== undefined && (await deps.io.scopes.stop(record.scope)) === "failed") {
    return pending;
  }
  const latest = store.launch(record.request.launchKey) ?? pending;
  // A crash after saving the PID but before episode binding leaves no episode the
  // coordinator could retire. Only a completed scope stop releases that reservation.
  const hadEpisodes =
    latest.receipt.restore?.state === "ended" && store.earlier(record.request.launchKey).length > 0;
  if (latest.receipt.episode === undefined && !hadEpisodes) {
    const said = deps.io.lastWords(latest) ?? "it said nothing";
    return status(store, latest, "failed", `launcher exited before episode registration: ${said}`);
  }
  return status(store, latest, "settled");
}
const RUNNING: ReadonlySet<string> = new Set(["reserved", "registered", "ready"]);
async function current(deps: LaunchDeps, store: TaskStore, record: Registration): Promise<Registration> {
  const { status: known, episode } = record.receipt;
  const isRestored = record.receipt.restore !== undefined;
  if (RUNNING.has(known) && isRestored && isOfEarlierBoot(deps, record)) {
    // Its pid may be another process's by now, so nothing is asked of it.
    return status(store, record, "exited", deps.io.lastWords(record));
  }
  if (known === "retiring" || (known === "exited" && episode === undefined)) {
    return await retire(deps, store, record);
  }
  let held = record;
  // One that comes back and was never started has nothing to adopt, and is started again.
  const isUnstarted = isRestored && record.scope === undefined;
  if (RUNNING.has(known) && !isUnstarted && !liveEpisode(deps, record)) {
    held = await adopt(deps, store, record);
  }
  const seen = observe(deps, store, held);
  if (seen.receipt.status === "exited") {
    // It may have ended while no daemon ran to see it.
    await endTerminal(deps, seen);
  }
  return seen;
}

export { current, type LaunchDeps, retire, start };
