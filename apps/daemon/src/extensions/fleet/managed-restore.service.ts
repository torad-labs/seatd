import type { ManagedRestore } from "@seatd/protocol/managed-restore.types";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { ProgramRecord, Registration } from "./managed.port.ts";
import { isEnding, isOfEarlierBoot, lossOf, OVER } from "./managed-loss.service.ts";
import { liveEpisode, save } from "./managed-observation.service.ts";
import { launchDirectory } from "./managed-reservation.service.ts";
import { afterLoss, begun, ended, isDue, reserved, waiting } from "./managed-restore.policy.ts";
import { endTerminal } from "./managed-terminal.service.ts";
import type { ManagedDeps, TaskStore } from "./task-store.port.ts";

/*
 * What brings a lost managed session back, for a launch that asked for it (docs/managed-pipes.md, "Sessions that come
 * back"): how its episode ended, the proof that nothing of it still runs, and the episode that takes its place.
 */

function withRestore(store: TaskStore, record: Registration, restore: ManagedRestore): Registration {
  return save(store, { ...record, receipt: { ...record.receipt, restore } });
}

const STILL_ENDING = "what is left of its last episode is still ending";
/** Decides what a launch whose episode is over becomes. A launch that does not come back is left as it is. */
function judged(deps: ManagedDeps, store: TaskStore, record: Registration): Registration {
  const { restore, status } = record.receipt;
  if (restore?.state !== "armed") {
    return record;
  }
  const isUnstarted = status === "reserved" && record.scope === undefined;
  if (!(isUnstarted || OVER.has(status))) {
    return record;
  }
  if (!isUnstarted && isEnding(deps, record)) {
    if (restore.reason === STILL_ENDING) {
      return record;
    }
    return withRestore(store, record, { ...restore, reason: STILL_ENDING });
  }
  return withRestore(store, record, afterLoss(restore, lossOf(deps, record)));
}

/** Whether the launch is to be looked at again: it waits, or it is armed and this daemon holds no live episode of it. */
function isUnfinished(deps: ManagedDeps, record: Registration): boolean {
  const state = record.receipt.restore?.state;
  return state === "waiting" || (state === "armed" && !liveEpisode(deps, record));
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

/** The program's process, while it may still be that one. */
function runningProgram(deps: ManagedDeps, program: ProgramRecord | undefined): number | undefined {
  const { pid, start, exit } = program ?? {};
  if (pid !== undefined && exit === undefined && mayRun(deps, { pid, start })) {
    return pid;
  }
}
/** Ends what is left of a lost episode. Answers why something of it may still run, or nothing once none can. */
async function remains(deps: ManagedDeps, record: Registration): Promise<string | undefined> {
  const { scope, run, start, pid: known } = record;
  const { io } = deps;
  if (scope === undefined || isOfEarlierBoot(deps, record)) {
    return;
  }
  if (run?.containment !== io.scopes.containment) {
    return "it was started under another service manager, which alone can say that it has ended";
  }
  if (known === undefined) {
    // The daemon that started it did not live to say so. From here on, a launcher that has not begun never does.
    io.fence(record);
  }
  if (!(await endTerminal(deps, record))) {
    return "its terminal is still ending";
  }
  // The program is the way to its own children where the host hides whose they are, but only while it is that program.
  let leader: number | undefined;
  if (io.program(record)?.start !== undefined) {
    leader = runningProgram(deps, io.program(record));
  }
  if ((await io.scopes.stop(scope, leader)) === "failed") {
    return "what it started could not be stopped";
  }
  const pid = known ?? io.launcherPid(record.receipt.directory);
  if (pid !== undefined && mayRun(deps, { pid, start })) {
    return "its launcher may still be running";
  }
  const program = io.program(record);
  if (runningProgram(deps, program) !== undefined) {
    return "its program may still be running";
  }
  // systemd has ended whatever was in the scope. Session containment may not have seen a program nothing tells of.
  const isUntold = program !== undefined && program.pid === undefined && program.exit === undefined;
  if (isUntold && io.scopes.containment === "session") {
    return "it is not known which process its program was";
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
      ...(request.scoped === true && { scoped: true }),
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

interface EnteringDeps {
  now(): number;
  readonly io: Pick<ManagedDeps["io"], "bootId"> & {
    readonly scopes: Pick<ManagedDeps["io"]["scopes"], "containment">;
  };
}
/** The launch as its episode is about to run in `scope`. A launch that was ended meanwhile is not started. */
function entering(
  deps: EnteringDeps,
  store: Pick<TaskStore, "launch">,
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

export { endRestoring, entering, isUnfinished, judged, succession, withRestore };
