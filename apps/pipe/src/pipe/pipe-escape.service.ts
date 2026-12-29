import type { SelfCommand } from "@seatd/pipe-plan/local-plan";
import {
  busSocketPathsOf,
  ESCAPE_MARKER,
  escapeArgvOf,
  hasNoNewPrivs,
  hasUnverifiableBusAddress,
  unitNameOf,
} from "./pipe-escape.policy.ts";
import {
  handoffDirPrefixOf,
  handoffFileOf,
  handoffTextOf,
  readyFileOf,
  restoredEnvOf,
} from "./pipe-escape-handoff.policy.ts";
import { type EscapeLaunch, type EscapeWatchDeps, runEscaped } from "./pipe-escape-watch.service.ts";

/*
 * The escape itself, run first, before the daemon is contacted. On Linux, with the no-new-privileges bit set, the
 * marker unset, `systemd-run` on PATH and a user bus that is either seen or of a form there is nothing to see, the
 * launcher writes its forwarded environment into a fresh hand-off folder and runs itself again as a transient user
 * service whose processes do not carry the bit.
 *
 * Which of the two runs launches is settled by one atomic unlink of the environment file, never by anybody's
 * exit: the manager can accept the unit after `systemd-run` has died, so that process ending says nothing about
 * whether a service's process will start, is starting, or has started. The run inside reads the file under its
 * checks, publishes its pid in the folder's ready file, and launches only if its own unlink then lands, so a
 * claim it wins always has that pid already standing. The outer launcher tries the unlink on a stop or when
 * the runner ends (`pipe-escape-watch.service.ts`). Only a won unlink allows a fallback in place. Stops go to
 * the claimant or end the launch without fallback; a started run's exit is the launch's. With `--pipe` the
 * launcher's own three files are
 * handed to the service as its standard streams and `systemd-run` reads none of them, so no byte of input is
 * spent before a run in place.
 *
 * The run inside is the same code with the marker set. It holds its stops with a guard from the first moment,
 * so one that lands before the program's own handlers exist ends it with that signal's exit, as a run in place
 * would end; it settles the claim before anything else — read, ready file, then the unlink — puts the
 * hand-off's pairs back into this process's environment, takes the marker back out of its environment, and
 * goes on where it is. With the marker set and no claim won — refused, absent, or already the launcher's — it
 * does nothing
 * at all: it ends without launching, and the launch is the outer launcher's to make or to forgo.
 */

/** The exit a run inside answers with when it holds no claim and so must not become the launch. */
const UNCLAIMED_EXIT = 1;

/**
 * What the escape runs over, each an edge its adapter holds: the watch's edges (`pipe-escape-watch.service.ts`),
 * and the rest — the status, PATH, the bus sockets, and the hand-off's reading. The launcher's own command is
 * asked for only once the escape is going ahead, so a launch that stays in place never names itself.
 */
interface PipeEscapeDeps extends EscapeWatchDeps {
  /** The escape exists only on Linux; off it nothing below is ever asked, the marker above aside. */
  readonly isLinux: boolean;
  readonly pid: number;
  /** This launcher as a command to run again, named only when the escape goes ahead. */
  self(): SelfCommand;
  /** This process's `/proc/self/status` text, or undefined when it cannot be read. */
  readStatus(): Promise<string | undefined>;
  /** `systemd-run`'s path on PATH, or undefined when there is none. */
  systemdRunPath(): string | undefined;
  /** Whether `path` is there and is a socket. */
  isSocket(path: string): Promise<boolean>;
  /** Makes a fresh owner-only folder on `prefix`, answering its path, or nothing when it cannot be made. */
  createHandoffDir(prefix: string): string | undefined;
  /** Creates the hand-off file owner-only and exclusively, answering whether it stands written. */
  writeHandoff(path: string, contents: string): boolean;
  /**
   * The hand-off file's text, read under its checks and claiming nothing: the unlink after it is the claim. Nothing
   * when the file is not one this launch wrote, or when none is there and the launch is the outer launcher's.
   */
  readHandoff(path: string): string | undefined;
  /**
   * Publishes the ready file with `pid`, the run inside's own, answering whether it stands published, and the start of
   * its life beside it first where that can be read (`readyRunOf`).
   */
  writeReady(path: string, pid: number): boolean;
  /** Makes this process's environment the hand-off's, the manager's own per-unit names aside. */
  restoreEnv(values: Readonly<Record<string, string>>): void;
  /** Takes the escape's marker back out of this process's environment, its work in this run being done. */
  clearEscapeMarker(): void;
}

/** The escape as `runPipeCommand` drives it: the escaped run's exit, or undefined to go on in place. */
interface PipeEscape {
  run(args: readonly string[]): Promise<number | undefined>;
}

function staysInPlace(deps: PipeEscapeDeps, reason: string): undefined {
  deps.err(`seatd-pipe: ${reason}; the program runs in place with the no-new-privileges bit set`);
}

/**
 * Whether the bus lets the escape be tried. An address with no file to look at is let through untouched; named
 * sockets are looked at, and none there at all is the one refusal before the start itself speaks.
 */
async function busAllowsEscape(deps: PipeEscapeDeps): Promise<boolean> {
  if (hasUnverifiableBusAddress(deps.env)) {
    return true;
  }
  const looked = await Promise.all(
    busSocketPathsOf(deps.env).map(async (path: string): Promise<boolean> => await deps.isSocket(path)),
  );
  return looked.includes(true);
}

/** Prepares the hand-off and the runner command within the stop watch's first turn. */
function prepareEscape(
  deps: PipeEscapeDeps,
  input: { readonly systemdRun: string; readonly args: readonly string[] },
): EscapeLaunch | undefined {
  // A launcher killed outright leaves this folder behind: owner-only, in the user's own runtime folder, it
  // holds nothing readable by anyone but the user who already held those values.
  const dir = deps.createHandoffDir(handoffDirPrefixOf(deps.env));
  if (dir === undefined) {
    return staysInPlace(deps, "the folder that hands its environment to the escaped run could not be made");
  }
  if (!deps.writeHandoff(handoffFileOf(dir), handoffTextOf(deps.env))) {
    deps.removeHandoffDir(dir);
    return staysInPlace(deps, "the file that hands its environment to the escaped run could not be written");
  }
  const argv = escapeArgvOf({
    systemdRun: input.systemdRun,
    unit: unitNameOf(deps.pid),
    handoffDir: dir,
    self: deps.self(),
    args: input.args,
  });
  return { argv, dir };
}

/**
 * The run inside the service, holding the marker: hold its stops, then settle the claim before anything else.
 * The ready file is published before the claiming unlink, never after it: a claim this run wins then always
 * has its pid already standing for the outer launcher, and one it cannot publish is never claimed at all, so
 * the launcher's own claim can still win the launch back. Only a won claim goes on, restored, and with the
 * marker taken back out of the environment its own children will be given.
 */
function runInside(deps: PipeEscapeDeps, handoffDir: string): typeof UNCLAIMED_EXIT | undefined {
  deps.guardStops();
  const handoff = deps.readHandoff(handoffFileOf(handoffDir));
  if (handoff === undefined) {
    return UNCLAIMED_EXIT;
  }
  if (!deps.writeReady(readyFileOf(handoffDir), deps.pid)) {
    return UNCLAIMED_EXIT;
  }
  if (deps.claimHandoff(handoffFileOf(handoffDir)) !== "claimed") {
    return UNCLAIMED_EXIT;
  }
  deps.restoreEnv(restoredEnvOf(handoff));
  deps.clearEscapeMarker();
  return undefined;
}

async function runEscape(deps: PipeEscapeDeps, args: readonly string[]): Promise<number | undefined> {
  const handoffDir = deps.env[ESCAPE_MARKER];
  if (handoffDir !== undefined) {
    return runInside(deps, handoffDir);
  }
  if (!deps.isLinux) {
    return undefined;
  }
  const status = await deps.readStatus();
  if (status === undefined || !hasNoNewPrivs(status)) {
    return undefined;
  }
  const systemdRun = deps.systemdRunPath();
  if (systemdRun === undefined) {
    return staysInPlace(deps, "systemd-run is not on PATH, so the launch cannot leave its process");
  }
  if (!(await busAllowsEscape(deps))) {
    return staysInPlace(deps, "no user bus is reachable, so the launch cannot leave its process");
  }
  return await runEscaped(deps, (): EscapeLaunch | undefined => prepareEscape(deps, { systemdRun, args }));
}

function createPipeEscape(deps: PipeEscapeDeps): PipeEscape {
  return {
    run: async (args: readonly string[]): Promise<number | undefined> => await runEscape(deps, args),
  };
}

export type { PipeEscape, PipeEscapeDeps };
export { createPipeEscape };
