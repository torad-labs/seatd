import type { ExactProcess } from "@seatd/host/process-signals.port";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatCore } from "./seat-core.service.ts";
import type { TakenTerminal } from "./seat-holding.port.ts";
import type { SeatProcess } from "./seat-launcher.port.ts";

/*
 * A held terminal no seat can own, found as this daemon takes the holder over: no open episode accounts for its
 * process, or another terminal already holds its seat. Nobody can reach it once it is released, and the holder hides
 * a released terminal from every reader, so it is never released while its process may run: a hang-up does not end a
 * process that ignores it. Its process is ended as a killed seat's is, by its exact identity, the holder's own handle
 * or else the life its pid names while the holder keeps it, never by the number alone; it counts as ended only on
 * proof, its exit reported or its life ended; then the scope its run recorded is stopped, and only then is the
 * terminal released. One not proven ended stays held, so the next daemon finds it again.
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

/**
 * Sends SIGKILL to the process by its exact identity: through the holder's handle, which answers whether it was
 * delivered; where it was not, to the recorded life itself; with neither, through the holder's own signal of the
 * child it keeps, which it refuses once that child has ended.
 */
async function killExactly(
  core: SeatCore,
  process: SeatProcess,
  life: ExactProcess | undefined,
): Promise<void> {
  if ((await process.stopExact?.(core.deps.clock)) === true) {
    return;
  }
  const { lives } = core.deps;
  if (life !== undefined && lives !== undefined) {
    lives.signal(life, "SIGKILL");
    return;
  }
  process.signal("SIGKILL");
}

/**
 * Settles once the process is proven ended: the holder reports its exit, or the holder can no longer report it and
 * its recorded life has ended. Each is an event this waits on; nothing is polled, and a signal sent proves nothing.
 */
function provenEnded(core: SeatCore, process: SeatProcess, life: ExactProcess | undefined): Promise<void> {
  const { lives } = core.deps;
  const isLifeEnded = (): boolean =>
    process.isReportable?.() === false && life !== undefined && lives?.presenceOf(life) === "gone";
  const { promise, resolve } = Promise.withResolvers<void>();
  const stopHearing = process.onUnreportable?.((): void => {
    if (isLifeEnded()) {
      finish();
    }
  });
  const finish = (): void => {
    stopHearing?.();
    resolve();
  };
  process.exited.then(finish, finish);
  if (isLifeEnded()) {
    finish();
  }
  return promise;
}

/** Ends the terminal's process on proof, stops its run's scope, and releases the terminal. */
async function endAndRelease(core: SeatCore, taken: TakenTerminal, seat: SeatName): Promise<void> {
  const { process, terminal } = taken;
  const { logger } = core.deps;
  if (terminal.exit === undefined) {
    const life = lifeOf(core, taken);
    await killExactly(core, process, life);
    await provenEnded(core, process, life);
  }
  const scope = scopeOfRun(core, seat, terminal.pid);
  let stopped = "none";
  if (scope !== undefined) {
    stopped = await core.deps.scopes.stop(scope);
  }
  process[Symbol.dispose]();
  logger.info("a held terminal no seat owns has ended, and is released", {
    terminal: terminal.id,
    pid: terminal.pid,
    scope,
    scopeStop: stopped,
  });
}

/**
 * Ends a held terminal no seat can own, and releases it once its process is proven ended. Runs beside the takeover,
 * which does not wait for it; a failure is logged and leaves the terminal held for the next daemon.
 */
export function endUnowned(
  core: SeatCore,
  unowned: { readonly taken: TakenTerminal; readonly seat: SeatName },
): void {
  const { taken, seat } = unowned;
  void endAndRelease(core, taken, seat).catch((error: unknown): void => {
    core.deps.logger.warn("a held terminal no seat owns could not be ended; it stays held", {
      terminal: taken.terminal.id,
      pid: taken.terminal.pid,
      error: String(error),
    });
  });
}
