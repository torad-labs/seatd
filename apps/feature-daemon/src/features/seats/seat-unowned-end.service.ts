import type { ExactProcess } from "@seatd/host/process-signals.port";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatCore } from "./seat-core.service.ts";
import type { TakenTerminal } from "./seat-holding.port.ts";

/*
 * A held terminal no seat can own, found as this daemon takes the holder over: no open episode accounts for its
 * process, or another terminal already holds its seat. It is released, which hangs it up, as it always was, so a
 * program that saves its work on the hang-up still does. But the holder then hides it from every reader, and a hang-up
 * does not end a program that ignores it. So the scope its run recorded is then stopped as a seat's stop stops it:
 * the scope's own kill signal, SIGHUP, and what is still there when the scope's stop timeout passes is killed, by
 * systemd on Linux and by the session containment where the host keeps no scopes. Once that stop has answered, the
 * life the terminal's pid named while the holder kept it is read: ended is the proof. A life still running, as a
 * leader outside its scope would be, is sent SIGKILL by that life alone, never by its number.
 */

/** The life the terminal's pid names now. The holder has not reaped its own child, so the number is still that one's. */
function lifeOf(core: SeatCore, taken: TakenTerminal): ExactProcess | undefined {
  const read = core.deps.lives?.lifeOf(taken.terminal.pid);
  if (read?.kind === "known") {
    return read.value;
  }
  return undefined;
}

/** The scope the seat's latest run recorded, when that run is this process's: another run's scope is not its to stop. */
function scopeOfRun(core: SeatCore, seat: SeatName, pid: number): ScopeName | undefined {
  const latest = core.deps.episodes.latestOf(seat);
  if (latest?.pid !== pid) {
    return undefined;
  }
  return latest.scope;
}

/** The process's life as read before its release: `ended` when the holder saw it exit; undefined when unreadable. */
type ReadLife = ExactProcess | "ended" | undefined;

/** Whether the life has ended, a zombie of it included. A life never read, or one the host will not answer for, has not. */
function isLifeEnded(core: SeatCore, life: ReadLife): boolean {
  if (life === "ended") {
    return true;
  }
  return life !== undefined && core.deps.lives?.presenceOf(life) === "gone";
}

/**
 * After the scope's stop has answered: the proof that the process has ended, or, for a life still running, SIGKILL to
 * that life alone and the proof read again. Answers whether the end is proven.
 */
function provenAfterStop(core: SeatCore, life: ReadLife): boolean {
  if (isLifeEnded(core, life)) {
    return true;
  }
  if (life !== undefined && life !== "ended") {
    core.deps.lives?.signal(life, "SIGKILL");
  }
  return isLifeEnded(core, life);
}

/** Hangs the terminal up by releasing it, then stops its run's scope and reads whether its process has ended. */
async function releaseAndStop(core: SeatCore, taken: TakenTerminal, seat: SeatName): Promise<void> {
  const { process, terminal } = taken;
  const { logger } = core.deps;
  let life: ReadLife = "ended";
  if (terminal.exit === undefined) {
    life = lifeOf(core, taken);
  }
  const scope = scopeOfRun(core, seat, terminal.pid);
  process[Symbol.dispose]();
  if (scope === undefined) {
    logger.warn("a held terminal no seat owns was hung up; no scope was recorded to stop what outlives it", {
      terminal: terminal.id,
      pid: terminal.pid,
    });
    return;
  }
  const stopped = await core.deps.scopes.stop(scope, terminal.pid);
  const isProven = provenAfterStop(core, life);
  const fields = { terminal: terminal.id, pid: terminal.pid, scope, scopeStop: stopped };
  if (isProven) {
    logger.info("a held terminal no seat owns was hung up, and its scope stopped", fields);
    return;
  }
  logger.warn(
    "a held terminal no seat owns was hung up and its scope stopped, but its process is not proven ended",
    { ...fields, reclaim: core.deps.scopes.reclaimCommandOf([scope]) },
  );
}

/**
 * Releases a held terminal no seat can own and stops what it leaves running. Runs beside the takeover, which does not
 * wait for a scope's stop; a failure is logged.
 */
export function endUnowned(
  core: SeatCore,
  unowned: { readonly taken: TakenTerminal; readonly seat: SeatName },
): void {
  const { taken, seat } = unowned;
  void releaseAndStop(core, taken, seat).catch((error: unknown): void => {
    core.deps.logger.warn("a held terminal no seat owns could not be stopped after its release", {
      terminal: taken.terminal.id,
      pid: taken.terminal.pid,
      error: String(error),
    });
  });
}
