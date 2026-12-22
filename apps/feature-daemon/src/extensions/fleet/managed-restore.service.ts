import type { ManagedLaunch } from "@seatd/protocol/managed-pipes";
import type { ManagedRestore } from "@seatd/protocol/managed-restore.types";
import type { ScopeName } from "#kernel/scope-name.ts";
import { parseSeatId } from "#kernel/seat-id.ts";
import type { ProgramRecord, Registration } from "./managed.port.ts";
import { liveEpisode, save } from "./managed-observation.service.ts";
import { launchDirectory } from "./managed-reservation.service.ts";
import { afterLoss, begun, ended, isDue, type Loss, reserved, waiting } from "./managed-restore.policy.ts";
import { endTerminal } from "./managed-terminal.service.ts";
import type { ManagedDeps, TaskStore } from "./task-store.port.ts";

/*
 * What brings a lost managed session back, for a launch that asked for it (docs/managed-pipes.md, "Sessions that come
 * back"): how its episode ended, the proof that nothing of it still runs, and the episode that takes its place.
 */

const OVER: ReadonlySet<ManagedLaunch["status"]> = new Set(["exited", "failed", "settled"]);

function withRestore(store: TaskStore, record: Registration, restore: ManagedRestore): Registration {
  return save(store, { ...record, receipt: { ...record.receipt, restore } });
}

/** Whether the episode was started in another boot of the host, which nothing of it outlived. Unknown is no. */
function isOfEarlierBoot(deps: ManagedDeps, { run, scope }: Registration): boolean {
  const now = deps.io.bootId();
  return scope !== undefined && run?.bootId !== undefined && now !== undefined && run.bootId !== now;
}

/** Whether the seat still has the episode's end to write, which says whether somebody stopped it. */
function isEnding(deps: ManagedDeps, record: Registration): boolean {
  const summary = deps.features.seats.summary(record.seat);
  return (
    liveEpisode(deps, record) ||
    (summary !== undefined &&
      summary.id === record.receipt.episode &&
      (!summary.hasExited || summary.scope !== undefined))
  );
}

function howProgramEnded(exit: ProgramRecord["exit"]): string | undefined {
  if (exit?.code !== undefined) {
    return `its program exited with ${exit.code}`;
  }
  if (exit?.signal !== undefined) {
    return `its program was ended by ${exit.signal}`;
  }
}

function lostTo(reason: string): Loss {
  return { kind: "lost", reason };
}
/** Why the launch has no process of its current episode: that one was never started. */
function unstarted({ run, receipt: { status, reason } }: Registration): Loss {
  if (status === "reserved") {
    return lostTo("seatd stopped before it was started");
  }
  const refusal = reason ?? "it could not be started";
  if (run === undefined) {
    return { kind: "refused", reason: refusal };
  }
  return lostTo(refusal);
}
function lossOf(deps: ManagedDeps, record: Registration): Loss {
  if (record.scope === undefined) {
    return unstarted(record);
  }
  const exit = deps.io.program(record)?.exit;
  if (exit?.code === 0) {
    return { kind: "finished" };
  }
  const id = parseSeatId(record.receipt.episode ?? "");
  if (id !== undefined && deps.episodes.get(id)?.terminal?.reason === "killed") {
    return { kind: "stopped" };
  }
  if (isOfEarlierBoot(deps, record)) {
    return lostTo("the host was restarted");
  }
  return lostTo(howProgramEnded(exit) ?? "its launcher ended before its program");
}

/** Decides what a launch whose episode is over becomes. A launch that does not come back is left as it is. */
function judged(deps: ManagedDeps, store: TaskStore, record: Registration): Registration {
  const { restore, status } = record.receipt;
  if (restore?.state !== "armed") {
    return record;
  }
  const isUnstarted = status === "reserved" && record.scope === undefined;
  if (!(isUnstarted || (OVER.has(status) && !isEnding(deps, record)))) {
    return record;
  }
  return withRestore(store, record, afterLoss(restore, lossOf(deps, record)));
}

/** Whether the launch is to be looked at again: it waits, or its lost episode is not over yet. */
function isUnfinished({ receipt: { restore, status } }: Registration): boolean {
  return (
    restore?.state === "waiting" ||
    (restore?.state === "armed" && (OVER.has(status) || status === "retiring"))
  );
}

/** Whether this life of the pid may still run. Without its start, any process of the pid may be it. */
function mayRun(
  deps: ManagedDeps,
  life: { readonly pid: number; readonly start?: string | undefined },
): boolean {
  const now = deps.io.facts.identity(life.pid);
  if (now.kind === "known") {
    return life.start === undefined || life.start === now.value.start;
  }
  return now.kind !== "absent";
}

/** Ends what is left of a lost episode. Answers why something of it may still run, or nothing once none can. */
async function remains(deps: ManagedDeps, record: Registration): Promise<string | undefined> {
  const { scope, run } = record;
  const { io } = deps;
  if (scope === undefined || isOfEarlierBoot(deps, record)) {
    return;
  }
  if (run?.containment !== io.scopes.containment) {
    return "it was started under another service manager, which alone can say that it has ended";
  }
  const pid = record.pid ?? io.launcherPid(record.receipt.directory);
  if (pid === undefined) {
    return "it is not known whether its launcher was started";
  }
  if (mayRun(deps, { pid, start: record.start })) {
    return "its launcher may still be running";
  }
  if (!(await endTerminal(deps, record))) {
    return "its terminal is still ending";
  }
  const program = io.program(record);
  // The program is the way to its own children where the host hides whose they are, but only while it is that program.
  let leader: number | undefined;
  if (program?.start !== undefined && mayRun(deps, program)) {
    leader = program.pid;
  }
  if ((await io.scopes.stop(scope, leader)) === "failed") {
    return "what it started could not be stopped";
  }
  if (program !== undefined && program.exit === undefined && mayRun(deps, program)) {
    return "its program may still be running";
  }
}

/** The launch's next episode: a journal of its own, and everything the launch was made of as it was. */
function successor(deps: ManagedDeps, lost: Registration, restore: ManagedRestore): Registration {
  const { request, owner, seat, run } = lost;
  const { launchKey, session, group, cwd, declaration } = lost.receipt;
  let { source } = lost;
  let { directory } = lost.receipt;
  if (lost.scope !== undefined) {
    source = deps.io.ids.uuid();
    directory = launchDirectory(deps);
  }
  return {
    request,
    owner,
    seat,
    source,
    ...(run !== undefined && { run }),
    receipt: {
      launchKey,
      session,
      seat: lost.receipt.seat,
      ...(group !== undefined && { group }),
      source,
      directory,
      cwd,
      declaration,
      status: "reserved",
      restore: reserved(restore),
    },
  };
}

/**
 * The episode to start in the place of the lost one, saved, once the wait is over and nothing of the lost one can still
 * run; nothing until then, and never for a launch that was ended meanwhile.
 */
async function succession(
  deps: ManagedDeps,
  store: TaskStore,
  record: Registration,
): Promise<Registration | undefined> {
  const { restore } = record.receipt;
  if (restore?.state !== "waiting" || !isDue(restore, { startedAt: record.run?.at, now: deps.now() })) {
    return;
  }
  const obstacle = await remains(deps, record);
  return store.transaction(() => {
    const held = store.launch(record.request.launchKey) ?? record;
    const now = held.receipt.restore;
    if (now?.state !== "waiting" || held.source !== record.source) {
      return;
    }
    if (obstacle !== undefined) {
      if (now.reason !== obstacle) {
        withRestore(store, held, waiting(now, obstacle));
      }
      return;
    }
    const next = successor(deps, held, now);
    if (held.scope === undefined) {
      store.saveLaunch(next);
    } else {
      store.succeed(held, next);
    }
    return next;
  });
}

/** The launch as its episode is about to run in `scope`. A launch that was ended meanwhile is not started. */
function entering(
  deps: ManagedDeps,
  store: TaskStore,
  { record, scope }: { readonly record: Registration; readonly scope: ScopeName },
): Registration {
  const { restore } = record.receipt;
  if (restore === undefined) {
    return { ...record, scope };
  }
  const held = store.launch(record.request.launchKey);
  if (held?.source !== record.source || held.receipt.restore?.state !== "armed") {
    throw new Error("managed launch ended before it was started");
  }
  const bootId = deps.io.bootId();
  const { containment } = deps.io.scopes;
  return {
    ...record,
    scope,
    run: {
      at: deps.now(),
      ...(bootId !== undefined && { bootId }),
      ...(containment !== undefined && { containment }),
    },
    receipt: { ...record.receipt, restore: begun(restore) },
  };
}
/** The launch never comes back from here on, whatever is under way for it. */
function endRestoring(store: TaskStore, launchKey: string, reason: string): void {
  const record = store.launch(launchKey);
  const restore = record?.receipt.restore;
  if (record !== undefined && restore !== undefined) {
    withRestore(store, record, ended(restore, reason));
  }
}

export { endRestoring, entering, isOfEarlierBoot, isUnfinished, judged, succession, withRestore };
