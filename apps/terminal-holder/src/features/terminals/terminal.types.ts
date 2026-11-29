import type { JsonValue } from "#kernel/json-value.ts";

/*
 * The terminals the holder keeps (docs/architecture.md): what a spawn asks
 * for, how a process ended, and what a controller is handed of each terminal it takes over.
 */

/** A terminal's size in cells. Each is from 1 to 65535: a window size is two unsigned 16-bit integers. */
export interface GridSize {
  readonly cols: number;
  readonly rows: number;
}

/** The signals a controller may send a terminal's process: the set allowed by the `signal` verb. */
export type TerminalSignal =
  | "SIGHUP"
  | "SIGINT"
  | "SIGQUIT"
  | "SIGTERM"
  | "SIGKILL"
  | "SIGUSR1"
  | "SIGUSR2"
  | "SIGCONT"
  | "SIGSTOP"
  | "SIGTSTP"
  | "SIGWINCH";

/** How a process ended: its code when it exited, the signal's name when a signal ended it. */
export interface TerminalExit {
  readonly code: number | undefined;
  readonly signal: string | undefined;
}

/** A process to start on a new pseudo-terminal. The holder adds nothing to any of it. */
export interface TerminalSpec {
  /** The program and its arguments. */
  readonly argv: readonly string[];
  readonly cwd: string;
  /** The process's whole environment. */
  readonly env: Readonly<Record<string, string>>;
  readonly size: GridSize;
  /** The terminal's name, as the pseudo-terminal is told it. */
  readonly terminalName: string;
}

/** A spawn: the process, and the controller's opaque tag, kept and handed back unread. */
export interface SpawnOrder extends TerminalSpec {
  readonly tag: JsonValue;
}

/** A checkpoint: bytes that redraw the screen at `size` as it stood once `offset` bytes had been read. */
export interface CheckpointOrder {
  readonly offset: number;
  readonly size: GridSize;
  readonly screen: Uint8Array;
}

/** One step of a replay after its checkpoint: a chunk the terminal read, or a resize, in the order they came. */
export type ReplayEntry =
  | { readonly kind: "chunk"; readonly bytes: Uint8Array }
  | { readonly kind: "resize"; readonly size: GridSize };

/** What rebuilds a terminal's screen: the checkpoint's screen, if one is held, then each entry in order. */
export interface ReplaySnapshot {
  /** The size to open the rebuilt screen at: the checkpoint's, or the terminal's at the first byte kept. */
  readonly size: GridSize;
  /** Output was dropped with no checkpoint to stand for it, so the rebuilt screen may lack what scrolled out. */
  readonly isTruncated: boolean;
  /** The checkpoint's screen, or undefined when the replay starts from the oldest byte it keeps. */
  readonly screen: Uint8Array | undefined;
  readonly entries: readonly ReplayEntry[];
}

/** One held terminal, as a controller that takes it over is handed it. */
export interface TerminalSnapshot {
  readonly id: number;
  readonly pid: number;
  /** The terminal's size now. */
  readonly size: GridSize;
  readonly tag: JsonValue;
  /** Wall time in ms since the epoch. */
  readonly spawnedAt: number;
  /** The bytes the terminal has read since it started, which is where its replay ends. */
  readonly offset: number;
  /** Undefined while the process runs, or while its exit waits for the terminal's last output. */
  readonly exit: TerminalExit | undefined;
  readonly replay: ReplaySnapshot;
}

/** Why the table did not do what it was asked. The server logs it: no answer frame carries it. */
export interface TerminalRefusal {
  readonly reason: string;
}

/** A terminal the table started: the id the holder gave it, and its process's pid. */
export interface SpawnedTerminal {
  readonly id: number;
  readonly pid: number;
}

/** Where the table's terminals report: each chunk as it is read, and each exit. */
export interface TerminalObserver {
  chunkRead(id: number, chunk: Uint8Array): void;
  exited(id: number, exit: TerminalExit): void;
}
