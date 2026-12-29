import { type LaunchRefusal, launchRefusalOf } from "@seatd/protocol/wire-refusals";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import { type NewSeatNameRefusal, newSeatNameRefusalReason } from "#kernel/seat-name.ts";
import type { Registration } from "./managed.port.ts";
import { controlledLaunch, failureName, type Pending } from "./managed-launcher.service.ts";
import { isOfEarlierBoot } from "./managed-loss.service.ts";
import { liveEpisode, observe, save, status, unstarted } from "./managed-observation.service.ts";
import { spawnRequest } from "./managed-reservation.service.ts";
import { ended } from "./managed-restore.policy.ts";
import { endingTerminal, endTerminal, hasTerminal } from "./managed-terminal.service.ts";
import type { ManagedDeps, TaskStore } from "./task-store.port.ts";

/** What starts and follows sessions, and says when one of them has ended. */
interface LaunchDeps extends ManagedDeps {
  onEnded(launchKey: string): void;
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
async function start(deps: LaunchDeps, store: TaskStore, asked: Registration): Promise<Registration> {
  const adapter = deps.io.adapterOf(asked);
  if (adapter === undefined) {
    const [program] = asked.request.template.argv;
    return status(store, asked, "failed", `no harness profile names a pipeAdapter for ${program}`);
  }
  const record = { ...asked, adapter };
  // The launcher's scope is this daemon's to place. A terminal beside it is a seat the launcher asks for itself.
  if (record.request.scoped === true && hasTerminal(record)) {
    return status(store, record, "failed", "a terminal bridge needs daemon access; use a pipe adapter");
  }
  const problem = await deps.io.launcherProblem({
    isScoped: record.request.scoped === true,
    hasGroupedTerminal: record.request.group !== undefined && hasTerminal(record),
    isRestored: record.request.restore === true,
  });
  if (problem?.isCutOff === true) {
    return unstarted(store, record, problem.reason);
  }
  if (problem !== undefined) {
    return status(store, record, "failed", problem.reason);
  }
  try {
    deps.io.prepare(record);
  } catch (error) {
    return status(store, record, "failed", `workspace unavailable: ${failureName(error)}`);
  }
  const pending: Pending = {};
  try {
    const saved = await spawn(deps, store, record, pending);
    if (saved.receipt.episode !== undefined) {
      pending.launcher?.admit?.();
      pending.launcher = undefined;
    }
    return saved;
  } finally {
    pending.launcher?.abort?.();
  }
}
/** Why a spawn was refused, in the words a caller of `spawn` itself is told: a kind alone says nothing to act on. */
function spawnRefusalReason(
  error: LaunchRefusal | { readonly kind: "nameRefused"; readonly refusal: NewSeatNameRefusal },
): string {
  if (error.kind === "nameRefused") {
    return newSeatNameRefusalReason(error.refusal);
  }
  return launchRefusalOf(error).reason;
}

async function spawn(
  deps: LaunchDeps,
  store: TaskStore,
  record: Registration,
  pending: Pending,
): Promise<Registration> {
  const launcher = controlledLaunch(deps, store, record, pending);
  const launched = await deps.features.seats.spawn(spawnRequest(record, deps), {
    external: { launcher: endingTerminal(deps, record, launcher) },
  });
  const saved = store.launch(record.request.launchKey) ?? record;
  if (!launched.ok || launched.value.episode === undefined) {
    if (saved.pid !== undefined) {
      return status(store, saved, "retiring");
    }
    if (!launched.ok) {
      const { error } = launched;
      const reason = `${error.kind}: ${spawnRefusalReason(error)}`;
      // A daemon that is stopping takes no spawn, and the launcher was never asked to start anything.
      if (error.kind === "shuttingDown" && saved.scope === undefined) {
        return unstarted(store, saved, reason);
      }
      return status(store, saved, "failed", reason);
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
async function launcherGone(
  deps: ManagedDeps,
  store: TaskStore,
  record: Registration,
): Promise<Registration> {
  if (record.receipt.episode === undefined) {
    return await retire(deps, store, record);
  }
  return status(store, record, "exited", deps.io.lastWords(record));
}
async function adopt(deps: LaunchDeps, store: TaskStore, record: Registration): Promise<Registration> {
  const {
    features: { seats },
    io,
  } = deps;
  const { receipt, scope, seat } = record;
  if (scope === undefined) {
    // No scope was made for it, so the daemon that reserved it ended before its launcher was started.
    return unstarted(store, record, "interrupted before launch");
  }
  // A launcher PID file cannot prove that the daemon admitted a scoped launch.
  if (record.request.scoped === true && record.pid === undefined) {
    return await retire(deps, store, record);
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
    return await launcherGone(deps, store, record);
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
function interrupted(store: TaskStore, record: Registration): Registration {
  const reason = "scoped launch interrupted before launcher PID registration";
  const { receipt } = record;
  if (receipt.restore === undefined) {
    return status(store, record, "failed", reason);
  }
  const restore = ended(receipt.restore, reason);
  return status(store, { ...record, receipt: { ...receipt, restore } }, "failed", reason);
}
/** A seat name can be reused. Wait only for this episode and its scope. */
function isSeatLeft(deps: ManagedDeps, record: Registration): boolean {
  const summary = deps.features.seats.summary(record.seat);
  return (
    summary !== undefined &&
    record.receipt.episode !== undefined &&
    summary.id === record.receipt.episode &&
    (!summary.hasExited || summary.scope !== undefined)
  );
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
  if (isSeatLeft(deps, record) || !hasEnded) {
    return pending;
  }
  if (record.scope !== undefined && (await deps.io.scopes.stop(record.scope)) === "failed") {
    return pending;
  }
  const latest = store.launch(record.request.launchKey) ?? pending;
  // Only a completed scope stop releases a reservation interrupted before episode binding.
  if (latest.request.scoped === true && latest.scope !== undefined && latest.pid === undefined) {
    return interrupted(store, latest);
  }
  const hadEpisodes =
    latest.receipt.restore?.state === "ended" && store.earlier(record.request.launchKey).length > 0;
  if (latest.receipt.episode === undefined && !hadEpisodes) {
    const said = deps.io.lastWords(latest) ?? "it said nothing";
    return status(store, latest, "failed", `launcher exited before episode registration: ${said}`);
  }
  return status(store, latest, "settled");
}
/** The states of a launch whose program is being started or runs. */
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

export { current, isSeatLeft, type LaunchDeps, RUNNING, retire, start };
