import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import type { Result } from "#kernel/result.ts";
import type { SeatExit, SeatSignal } from "./seat.types.ts";
import type { ScopeLaunch } from "./seat-scopes.port.ts";
import type { SeatOwner } from "./seat-tag.policy.ts";

/** Everything a launcher needs to start one seat process. The environment is already sanitized. */
export interface ProcessSpec {
  readonly executable: AbsolutePath;
  readonly args: readonly string[];
  readonly cwd: AbsolutePath;
  readonly env: Readonly<Record<string, string>>;
  readonly size: GridSize;
  /** The wrapper the scope port prepared, or undefined for an uncapped seat. */
  readonly scope: ScopeLaunch | undefined;
  /**
   * The seat the process runs. The terminal holder keeps it in the terminal's tag for the next daemon
   * (20-terminal-holder.md section 6.2); an in-process launcher does not read it.
   */
  readonly owner: SeatOwner;
}

/** How the process ended: its exit code, or the name of the signal that killed it. */
export type ProcessExit = SeatExit;

export interface ProcessSpawnFailure {
  readonly kind: "launchFailed";
  readonly reason: string;
}

/**
 * Who wrote bytes to a seat. `caller` is input typed for it: keys, a submit, the wake turn.
 * `terminalReply` is the screen's answer to a query the program itself sent, such as a cursor-position
 * report. A real terminal takes both alike. A scripted backend plays its next turn on `caller` input
 * only, so a reply never advances a script or a recording as if someone had typed.
 */
export type WriteOrigin = "caller" | "terminalReply";

/** One running seat process. Disposing it releases the terminal; it does not signal the process. */
export interface SeatProcess extends Disposable {
  readonly pid: number;
  write(bytes: Uint8Array, origin: WriteOrigin): void;
  resize(size: GridSize): void;
  signal(signal: SeatSignal): void;
  /**
   * Whether a signal sent now goes straight to this process through a handle bound to it. A process that is held
   * across a lost link, where a signal waits to be replayed, or that is known only by its pid, never says so: absent
   * or false means the signal's reach is unknown, and a Stop by episode refuses it before it signals anything.
   */
  isSignalBound?(): boolean;
  /** Exactly one listener, handed each chunk as delivered, with no copy. */
  onData(listener: (chunk: Uint8Array) => void): void;
  readonly exited: Promise<ProcessExit>;
}

/**
 * What seats needs to start a process. The answer may come in a later turn, when the terminal is held by
 * another process, so the seat stays `spawning` until it comes. An in-process launcher answers in the
 * same turn.
 */
export interface SeatLauncher {
  spawn(spec: ProcessSpec): Promise<Result<SeatProcess, ProcessSpawnFailure>>;
}
