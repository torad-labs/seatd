import type { BuildIdentity } from "@seatd/protocol/build-identity";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { HolderSignal } from "./holder-protocol.ts";

/*
 * Every message of the holder protocol, one discriminated union per direction (holder-protocol.ts has the
 * table). `kind` names the frame's kind and travels as its kind byte, never inside the payload. Each other field
 * travels under its own name. A terminal id is an integer from 1 to `MAX_TERMINAL_ID`; columns and rows from 1 to
 * `MAX_GRID_EXTENT`; an offset, a request number, a pid and a time in ms are non-negative safe integers.
 */

/** How a process ended: its code when it exited, the signal's name when a signal ended it. */
export interface HolderExit {
  readonly code: number | undefined;
  readonly signal: string | undefined;
}

/** The fields of `hello`. */
export interface HelloFields {
  /** The protocol the controller speaks. A reader takes any integer, and the holder refuses all but 1. */
  readonly protocol: number;
  /** The contents of `holder.token`. */
  readonly token: string;
  readonly capabilities: readonly string[];
}

/** The fields of `spawn`. */
export interface SpawnFields {
  /** The controller's own number for the answer, `spawned` or `spawnFailed`. */
  readonly request: number;
  /** The program and its arguments. The first is the program, found as `Bun.spawn` finds it. */
  readonly argv: readonly string[];
  readonly cwd: string;
  /** The process's whole environment: the holder adds nothing to it. */
  readonly env: Readonly<Record<string, string>>;
  readonly cols: number;
  readonly rows: number;
  /** The terminal's name, as the pseudo-terminal is told it. `TERM` is the environment's business. */
  readonly terminalName: string;
  /** The controller's opaque record of the terminal, handed back in its `terminal` frame. */
  readonly tag: JsonValue;
}

/** The fields of `data`, `replayData` and `write`: a terminal and its bytes. */
export interface BytesFields {
  readonly id: number;
  readonly bytes: Uint8Array;
}

/** The fields of `resize` and `replayResize`. */
export interface ResizeFields {
  readonly id: number;
  readonly cols: number;
  readonly rows: number;
}

/** The fields of `signal`. */
export interface SignalFields {
  readonly id: number;
  readonly signal: HolderSignal;
}

/** The fields of `checkpoint` (doc 20 section 5). */
export interface CheckpointFields {
  readonly id: number;
  /** The bytes the terminal had read when the screen stood as `screen` draws it. A chunk's end. */
  readonly offset: number;
  readonly cols: number;
  readonly rows: number;
  /** Bytes that redraw the screen at `cols` by `rows`. Base64 on the wire. */
  readonly screen: Uint8Array;
}

/** The fields of `release`, `replayEnd` and any other message that names one terminal and nothing else. */
export interface TerminalRef {
  readonly id: number;
}

/** The holder process a controller reached. `instance` is a random id per holder process. */
export interface HolderIdentity {
  readonly pid: number;
  readonly instance: string;
  /** Wall time in ms since the epoch. */
  readonly startedAt: number;
}

/** The fields of `welcome`. */
export interface WelcomeFields {
  /** `HOLDER_PROTOCOL_VERSION`. A reader takes any integer, and a controller judges it. */
  readonly protocol: number;
  readonly capabilities: readonly string[];
  readonly holder: HolderIdentity;
  /** `SEATD_HOLDER_REPLAY_BYTES`: the most output a replay keeps after its checkpoint. */
  readonly replayBytes: number;
  /**
   * The holder's build. A holder keeps the build it started with across daemon upgrades on purpose, so its daemon
   * names it beside its own rather than assume they match.
   */
  readonly build: BuildIdentity;
}

/** `welcome` as a controller reads it: a holder built before welcomes named a build names none. */
export interface WelcomeHeard extends Omit<WelcomeFields, "build"> {
  readonly build: BuildIdentity | undefined;
}

/** The fields of `refused`: why the holder will not take this controller. */
export interface RefusedFields {
  readonly reason: string;
}

/** Where a terminal's replay starts: the size to open its screen at, and whether older output was dropped. */
export interface ReplayHeader {
  readonly cols: number;
  readonly rows: number;
  readonly isTruncated: boolean;
}

/** The fields of `terminal`: one held terminal, sent after `welcome`. Its replay frames follow. */
export interface TerminalFields {
  readonly id: number;
  readonly pid: number;
  /** The terminal's size now. */
  readonly cols: number;
  readonly rows: number;
  readonly tag: JsonValue;
  /** Wall time in ms since the epoch. */
  readonly spawnedAt: number;
  /** The bytes the terminal has read since it started, counted to the end of the replay that follows. */
  readonly offset: number;
  /** Undefined while the process runs. Left out of the frame then. */
  readonly exit: HolderExit | undefined;
  readonly replay: ReplayHeader;
}

/** The fields of `spawned`. */
export interface SpawnedFields {
  readonly request: number;
  readonly id: number;
  readonly pid: number;
}

/** The fields of `spawnFailed`: nothing was started. */
export interface SpawnFailedFields {
  readonly request: number;
  readonly reason: string;
}

/** The fields of `exited`: the process ended, and the terminal's record stays until `release`. */
export interface ExitedFields extends HolderExit {
  readonly id: number;
}

/** The fields of `stopping`. */
export interface StoppingFields {
  /** How long the holder gives its processes before it sends SIGKILL to what is left. */
  readonly deadlineMs: number;
}

/** A demand-driven observation of the holder's own live terminal leader. */
export interface ObserveWaitFields {
  readonly request: number;
  readonly id: number;
  readonly pid: number;
  readonly startIdentity: string;
  readonly holderInstance: string;
}

export interface WaitObservedFields extends ObserveWaitFields {
  readonly sampledAt: number;
  readonly cpuTicks: number | null;
  readonly hasTerminalInputWait: boolean;
  readonly reason: string;
}

/** The fields of `stopExact`: stop the process terminal `id` holds, and answer `request`. */
export interface StopExactFields {
  readonly request: number;
  readonly id: number;
}

/**
 * On the wire, `delivered` is true when the holder requested SIGKILL through this terminal's process handle
 * and then observed a SIGKILL exit on that same handle. This does not identify which sender caused the exit.
 * False means unconfirmed, including a process that already ended or no exit observed within the deadline.
 */
export interface StopAnsweredFields extends StopExactFields {
  readonly isDelivered: boolean;
}

export interface StopExactMessage extends StopExactFields {
  readonly kind: "stopExact";
}
export interface StopAnsweredMessage extends StopAnsweredFields {
  readonly kind: "stopAnswered";
}

export interface ObserveWaitMessage extends ObserveWaitFields {
  readonly kind: "observeWait";
}
export interface WaitObservedMessage extends WaitObservedFields {
  readonly kind: "waitObserved";
}

export interface HelloMessage extends HelloFields {
  readonly kind: "hello";
}
export interface SpawnMessage extends SpawnFields {
  readonly kind: "spawn";
}
export interface WriteMessage extends BytesFields {
  readonly kind: "write";
}
export interface ResizeMessage extends ResizeFields {
  readonly kind: "resize";
}
export interface SignalMessage extends SignalFields {
  readonly kind: "signal";
}
export interface CheckpointMessage extends CheckpointFields {
  readonly kind: "checkpoint";
}
export interface ReleaseMessage extends TerminalRef {
  readonly kind: "release";
}
export interface DetachMessage {
  readonly kind: "detach";
}

/** Everything a controller sends the holder. */
export type ControllerMessage =
  | HelloMessage
  | SpawnMessage
  | WriteMessage
  | ResizeMessage
  | SignalMessage
  | CheckpointMessage
  | ReleaseMessage
  | ObserveWaitMessage
  | StopExactMessage
  | DetachMessage;

export interface WelcomeMessage extends WelcomeHeard {
  readonly kind: "welcome";
}
export interface RefusedMessage extends RefusedFields {
  readonly kind: "refused";
}
export interface SupersededMessage {
  readonly kind: "superseded";
}
export interface TerminalMessage extends TerminalFields {
  readonly kind: "terminal";
}
export interface ReplayDataMessage extends BytesFields {
  readonly kind: "replayData";
}
export interface ReplayResizeMessage extends ResizeFields {
  readonly kind: "replayResize";
}
export interface ReplayEndMessage extends TerminalRef {
  readonly kind: "replayEnd";
}
export interface HeldEndMessage {
  readonly kind: "heldEnd";
}
export interface SpawnedMessage extends SpawnedFields {
  readonly kind: "spawned";
}
export interface SpawnFailedMessage extends SpawnFailedFields {
  readonly kind: "spawnFailed";
}
export interface DataMessage extends BytesFields {
  readonly kind: "data";
}
export interface ExitedMessage extends ExitedFields {
  readonly kind: "exited";
}
export interface StoppingMessage extends StoppingFields {
  readonly kind: "stopping";
}

/** Everything the holder sends its controller. */
export type HolderMessage =
  | WelcomeMessage
  | RefusedMessage
  | SupersededMessage
  | TerminalMessage
  | ReplayDataMessage
  | ReplayResizeMessage
  | ReplayEndMessage
  | HeldEndMessage
  | SpawnedMessage
  | SpawnFailedMessage
  | DataMessage
  | ExitedMessage
  | WaitObservedMessage
  | StopAnsweredMessage
  | { readonly kind: "outputGap"; readonly id: number }
  | StoppingMessage;
