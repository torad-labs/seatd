import type { BuildIdentity } from "@seatd/protocol/build-identity";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import type { InputRefusal } from "#kernel/input-refusal.ts";
import type { Result } from "#kernel/result.ts";
import type { HeldTag, SeatExit, SeatSignal } from "./seat.types.ts";
import type { WriteOutcome } from "./seat-input.types.ts";
import type { TerminalWaitObservation, TerminalWaitRequest } from "./terminal-wait.port.ts";

/*
 * The terminal holder, in the seats feature's terms (20-terminal-holder.md). It is the process that
 * keeps each seat's terminal across a release of this daemon: it starts a process on a terminal,
 * holds it open, keeps the last part of what it wrote, and hands every terminal it holds to the
 * next daemon that connects. It parses nothing and decides nothing. `adapters/terminal-holder/`
 * implements this port over `holder.sock`, and `terminal-holder.memory.ts` implements it in memory.
 */

/** The holder process reached. `instance` is new for every life of the holder, a restart's included. */
export interface HolderIdentity {
  readonly isProtected?: boolean;
  readonly instance: string;
  readonly pid: number;
  /** Wall time in ms since the epoch. */
  readonly startedAt: number;
  /** The most output a replay keeps after its checkpoint. */
  readonly replayBytes: number;
  /** The holder's build, which it keeps across daemon upgrades; absent from a holder too old to name it. */
  readonly build?: BuildIdentity | undefined;
}

/** One step of a replay: output as the terminal read it, or a resize, in the order they happened. */
export type ReplayStep =
  | { readonly kind: "output"; readonly bytes: Uint8Array }
  | { readonly kind: "resize"; readonly size: GridSize };

/**
 * What rebuilds a terminal's screen: the last checkpoint, which is the first output step when there is
 * one, then everything after it (20-terminal-holder.md section 5).
 */
export interface TerminalReplay {
  /** The size the screen opens at before the first step. */
  readonly size: GridSize;
  readonly steps: readonly ReplayStep[];
  /** Older output was dropped to keep the replay inside the holder's cap. */
  readonly isTruncated: boolean;
}

/** One terminal the holder holds, as a controller finds it when it connects. */
export interface HeldTerminal {
  readonly id: number;
  readonly pid: number;
  /** The terminal's size now. */
  readonly size: GridSize;
  readonly tag: HeldTag;
  /** Wall time in ms since the epoch. */
  readonly spawnedAt: number;
  /** The bytes the terminal has read since it started, counted to the end of its replay. */
  readonly offset: number;
  /** How the process ended while no controller heard it, or undefined while it runs. */
  readonly exit: SeatExit | undefined;
  readonly replay: TerminalReplay;
}

/** A process to start on a new terminal. The environment is the process's whole environment. */
export interface TerminalSpawn {
  readonly argv: readonly string[];
  readonly cwd: AbsolutePath;
  readonly env: Readonly<Record<string, string>>;
  readonly size: GridSize;
  /** The name the terminal is given. `TERM` is the environment's. */
  readonly terminalName: string;
  readonly tag: HeldTag;
}

/** The terminal a spawn started. */
export interface StartedTerminal {
  readonly id: number;
  readonly pid: number;
}

/** Why a spawn started no terminal, or none in time. */
export interface TerminalSpawnFailure {
  readonly reason: string;
  /** For a spawn the holder had not answered in time: settles once it has, or never can, and what it started was killed. */
  readonly lateEnd?: Promise<void> | undefined;
}

/** Bytes that redraw a screen at `size` as it stood once the terminal had read `offset` bytes. */
export interface ScreenCheckpoint {
  readonly offset: number;
  readonly size: GridSize;
  readonly screen: Uint8Array;
}

/** Why a connection ended without a `detach`: another controller took it, or it broke. */
export type HolderDisconnect =
  | { readonly kind: "superseded" }
  | { readonly kind: "lost"; readonly reason: string };

/** Why a connection could not be made: nothing answered, or the holder refused this controller. */
export interface HolderRefusal {
  readonly kind: "unreachable" | "refused";
  readonly reason: string;
}

/**
 * What the holder tells its controller as it happens, in the order it happened: a terminal's output
 * never passes its exit. Nothing arrives after `disconnected`, and nothing after a `detach`.
 */
export interface HolderEvents {
  /** This controller cannot checkpoint this terminal until a new handover. */
  outputGap?(id: number): void;
  output(id: number, chunk: Uint8Array): void;
  exited(id: number, exit: SeatExit): void;
  /** The holder is stopping and closes every terminal. Their exits follow. */
  stopping(deadlineMs: number): void;
  disconnected(cause: HolderDisconnect): void;
}

/** One controller's connection. Only one is open at a time: a new one supersedes the last. */
export interface HolderConnection {
  /** Optional for legacy/memory holders. Missing support is explicit uncertainty. */
  observeInput?(request: TerminalWaitRequest): Promise<TerminalWaitObservation>;
  readonly identity: HolderIdentity;
  /** Every terminal the holder held when this connection was made, each with its replay. */
  readonly held: readonly HeldTerminal[];
  /** Answers once the holder started the process or refused it. A connection that ends first, or a stalled holder, fails it. */
  spawn(spawn: TerminalSpawn): Promise<Result<StartedTerminal, TerminalSpawnFailure>>;
  /**
   * Bytes for the terminal, as a keyboard sends them. Taken means queued for the holder in order behind what came
   * before, and never sent again by this daemon. Only holderLost leaves it uncertain whether refused bytes arrived.
   */
  write(id: number, bytes: Uint8Array): WriteOutcome;
  /**
   * Why a write of this many bytes would be refused now, or undefined when it would be taken. Sends nothing. A holder
   * that cannot say leaves it out, which reads as taken.
   */
  inputRefusal?(byteLength: number): InputRefusal | undefined;
  resize(id: number, size: GridSize): void;
  signal(id: number, signal: SeatSignal): void;
  /** Never queued across connections. A lost acknowledgement or an older holder answers false. */
  stopExact?(id: number): Promise<boolean>;
  checkpoint(id: number, checkpoint: ScreenCheckpoint): void;
  /** Closes the terminal if it is open, which hangs its process up, and forgets it. */
  release(id: number): void;
  /** A planned goodbye: the holder keeps every terminal for the next controller, and this connection ends. */
  detach(): void;
  /** Sends a planned goodbye and waits until queued checkpoints and `detach` drain, or `deadlineMs` passes. */
  detachAndDrain?(deadlineMs: number): Promise<void>;
}

export interface TerminalHolder {
  connect(events: HolderEvents): Promise<Result<HolderConnection, HolderRefusal>>;
}
