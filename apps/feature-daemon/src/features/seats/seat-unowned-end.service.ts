import type { ExactProcess } from "@seatd/host/process-signals.port";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatCore } from "./seat-core.service.ts";
import type { TakenTerminal } from "./seat-holding.port.ts";
import type { ScopeStopOutcome } from "./seat-scopes.port.ts";

/*
 * A held terminal no seat can own, found as this daemon takes the holder over: no open episode accounts for its
 * process, or another terminal already holds its seat. It is released, which hangs it up, as it always was, so a
 * program that saves its work on the hang-up still does. The holder then hides it from every reader, so no later
 * daemon sees it again; and a hang-up does not end a program that ignores it, nor a child its program left behind.
 * So the scope its run recorded is then stopped through the same stop a seat's stop asks for: the scope's own kill
 * signal, SIGHUP, and whatever is still there when the scope's stop timeout passes is killed, by systemd on Linux and
 * by the session containment where the host keeps no scopes. That stop is the one kill here; nothing is signalled by
 * a number. Once it has answered, the life the terminal's pid named at take-over is read, and ended is the proof. A
 * stop that failed, or a life still running after it, as a leader outside its own scope would be, is logged as not
 * proven ended with the command that stops the scope; the terminal, released before the stop, is not held again.
 *
 * What the run left is read at take-over, before anything is awaited: the life, while the holder has not reaped its
 * child, so the pid is still that one's; and the scope of the seat's latest episode, only where that episode is
 * this pid's and has ended. A scope an open episode records belongs to a seat that runs, and is never this one's.
 */

/** The process's life as read at take-over: `ended` when the holder saw it exit; undefined when unreadable. */
type ReadLife = ExactProcess | "ended" | undefined;

/** What a released terminal's run left to end, read at take-over. */
interface UnownedRun {
  readonly taken: TakenTerminal;
  readonly life: ReadLife;
  readonly scope: ScopeName | undefined;
}

function lifeAtTakeOver(core: SeatCore, taken: TakenTerminal): ReadLife {
  if (taken.terminal.exit !== undefined) {
    return "ended";
  }
  const read = core.deps.lives?.lifeOf(taken.terminal.pid);
  if (read?.kind === "known") {
    return read.value;
  }
  return undefined;
}

/** The scope the seat's latest episode recorded, where that episode is this pid's run and has ended. */
function scopeOfEndedRun(core: SeatCore, seat: SeatName, pid: number): ScopeName | undefined {
  const latest = core.deps.episodes.latestOf(seat);
  if (latest?.pid !== pid || latest.terminal === undefined) {
    return undefined;
  }
  return latest.scope;
}

/** Whether the life has ended, a zombie of it included. A life never read, or one the host will not answer for, has not. */
function isLifeEnded(core: SeatCore, life: ReadLife): boolean {
  if (life === "ended") {
    return true;
  }
  return life !== undefined && core.deps.lives?.presenceOf(life) === "gone";
}

/** The scope's stop, as a seat's stop asks it; a stop that throws has failed. */
async function stopScope(core: SeatCore, run: UnownedRun, scope: ScopeName): Promise<ScopeStopOutcome> {
  let leader: number | undefined = run.taken.terminal.pid;
  if (isLifeEnded(core, run.life)) {
    leader = undefined;
  }
  try {
    return await core.deps.scopes.stop(scope, leader);
  } catch (error) {
    core.deps.logger.warn("stopping a released terminal's scope threw", { scope, error: String(error) });
    return "failed";
  }
}

/** Hangs the terminal up by releasing it, then stops its run's scope and reads whether its process has ended. */
async function releaseAndStop(core: SeatCore, run: UnownedRun): Promise<void> {
  const { process, terminal } = run.taken;
  const { logger } = core.deps;
  const { scope } = run;
  process[Symbol.dispose]();
  if (scope === undefined) {
    logger.warn("a held terminal no seat owns was hung up; no ended run of its recorded a scope to stop", {
      terminal: terminal.id,
      pid: terminal.pid,
    });
    return;
  }
  const stopped = await stopScope(core, run, scope);
  const fields = { terminal: terminal.id, pid: terminal.pid, scope, scopeStop: stopped };
  if (stopped !== "failed" && isLifeEnded(core, run.life)) {
    logger.info(
      "a held terminal no seat owns was hung up and its scope stopped; its process has ended",
      fields,
    );
    return;
  }
  logger.warn("a held terminal no seat owns was hung up, but its process is not proven ended", {
    ...fields,
    reclaim: core.deps.scopes.reclaimCommandOf([scope]),
  });
}

/**
 * Releases a held terminal no seat can own and stops what it leaves running. What its run left is read now, at
 * take-over; the stop runs beside the takeover, which does not wait for it, and a failure is logged.
 */
export function endUnowned(
  core: SeatCore,
  unowned: { readonly taken: TakenTerminal; readonly seat: SeatName },
): void {
  const { taken, seat } = unowned;
  const run: UnownedRun = {
    taken,
    life: lifeAtTakeOver(core, taken),
    scope: scopeOfEndedRun(core, seat, taken.terminal.pid),
  };
  void releaseAndStop(core, run).catch((error: unknown): void => {
    core.deps.logger.warn("a held terminal no seat owns could not be stopped after its release", {
      terminal: taken.terminal.id,
      pid: taken.terminal.pid,
      error: String(error),
    });
  });
}
