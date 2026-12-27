import type { EpisodeId } from "#kernel/episode-id.ts";
import type { InputKind } from "#kernel/input-box.ts";
import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";

export type ScreenHash = number;

export interface SeatGone {
  readonly kind: "seatGone";
  readonly seat: SeatName;
}

/**
 * A pipe seat's launcher took no line (docs/architecture.md), or a terminal took no key (docs/architecture.md), so nothing
 * reached the program and a resend is safe.
 */
export interface InputNotTaken {
  readonly kind: "inputNotTaken";
  readonly reason: string;
  /**
   * Set when the launcher or the terminal may take it later, so the message waits instead of failing.
   * `terminal-unreachable`: the terminal's holder was out of reach or behind with its input, which passes.
   */
  readonly wait?: LauncherWait["wait"] | "terminal-unreachable" | undefined;
}

/**
 * Why a pipe seat's launcher takes no line now, though it may later. `launcher-busy`: another line waits in its slot,
 * its program is being replaced, or it handed the line back until what runs before it is through, each of which ends.
 * `launcher-not-asking`: it asks for no input, which may never end.
 */
export interface LauncherWait {
  readonly wait: "launcher-busy" | "launcher-not-asking";
  readonly reason: string;
}

export type SubmitFailure =
  | SeatGone
  | { readonly kind: "pasteMarkerInText" }
  | InputNotTaken
  /** A terminal accepted the paste but the loop lost its receipt. Only acknowledged Enters count. */
  | { readonly kind: "actuationUncertain"; readonly attempts: number; readonly cause?: unknown };

export interface SubmitReceipt {
  /** How the closed loop ended (`SubmitOutcome` in the submit feature): `submitted`, `inputNotEmpty` and the rest. */
  readonly outcome: { readonly kind: string; readonly attempts: number };
  readonly screenHash: ScreenHash;
}

/**
 * Messaging feature -> submit path (docs/cli-reference.md §8).
 * Mirrors SubmitService + the shell wall probe; the verbatim signature builders on both sides code to.
 */
export interface SubmitPort {
  /** `sent.session` is the session the message was sent to (`sessionOf`): a pipe seat takes only its session's turns. */
  submit(
    seat: SeatName,
    text: string,
    sent?: { readonly session: EpisodeId | undefined; isCurrent?(): boolean },
  ): Promise<Result<SubmitReceipt, SubmitFailure>>;
  /**
   * The session a message sent to the seat now is sent to, fixed on its row when the daemon takes it: the session of
   * the episode it is pinned to, or the one the seat's process runs or waits for its launcher to register again.
   * Undefined when the seat has none. Absent means none has.
   */
  sessionOf?(seat: SeatName, pinned: EpisodeId | undefined): EpisodeId | undefined;
  /** A pinned delivery needs positive evidence that its episode still owns this input. */
  isReconnecting?(seat: SeatName, episode: EpisodeId): boolean;
  liveRun?(seat: SeatName): EpisodeId | undefined;
  seatOf?(address: SeatName): SeatName;
  isShellSeat(seat: SeatName): boolean;
  /** True for a pipe seat, whose input belongs to the program that started it (docs/architecture.md). Absent means none is. */
  isPipeSeat?(seat: SeatName): boolean;
  /**
   * True for a pipe seat whose program reads a person's own turn as a line its launcher writes between its caller's
   * lines (its profile's `pipeTurn`); `submit` then hands that line over. Absent means none does.
   */
  takesPipeTurns?(seat: SeatName): boolean;
  /** Why the seat's launcher takes no line sent to `session` now though it may later. Absent means it always may. */
  launcherWait?(seat: SeatName, session: EpisodeId | undefined): LauncherWait | undefined;
  /** True when the seat's frame currently shows a modal that should hold delivery (docs/cli-reference.md §4.5). Absent means never held. */
  isModalHeld?(seat: SeatName): boolean;
  /**
   * False while the seat's harness profile names an input box or a composer and its frame draws none yet, as while the
   * program starts (docs/cli-reference.md §4.5). True for a seat whose harness draws neither, and for a frame that
   * cannot be read, which the closed loop then reports. Absent means the input is always shown.
   */
  isInputShown?(seat: SeatName): boolean;
  /**
   * True while the seat's input is drawn and holds text: a draft someone is writing, or a message the program moved
   * back there, or one it has not taken yet. No key is typed into such an input. False for an input that is empty,
   * not drawn, or cannot be read, which the closed loop then reports. Absent means no input ever holds a draft.
   */
  holdsDraft?(seat: SeatName): boolean;
  /**
   * What is read as the seat's input: its box, its composer, or its whole screen. It names what a row
   * waits for when that input holds text. Absent means the box.
   */
  inputKind?(seat: SeatName): InputKind;
  /**
   * Whether the seat's readable screen carries any cell style at all (non-default SGR attribute or color).
   * False for a wholly unstyled screen, where a dim suggestion or placeholder cannot be told from typed text.
   * Undefined when no screen cells could be read. Absent means unknown.
   */
  screenHasStyles?(seat: SeatName): boolean | undefined;
  /**
   * True while no paste may start on any seat, as while the daemon stops (docs/cli-reference.md §4.5). A row's
   * turn then writes nothing and ends, so the row stays queued or held as it was for the next daemon, and no
   * modal hold is stamped or timed for it. Absent means pastes may always start.
   */
  isPaused?(): boolean;
}
