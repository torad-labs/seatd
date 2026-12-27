import type { PipeTarget } from "#kernel/pipe-target.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/**
 * How a pipe seat's inbox reaches the program its caller runs (docs/harness-profiles.md section 14): one line at a time into
 * the program's input through the seat's launcher, as Claude Desktop writes its own, and the program's transcript
 * read for what became of each message. seatd never reads the program's output, which goes to the caller whole, so
 * the program's answer to a line seatd writes is not seatd's to read: only the transcript says.
 */
/** What a pipe message takes from the current child: its target, replacement generation, and whether one is awaited. */
export interface PipeTargetSnapshot {
  readonly target: PipeTarget | undefined;
  readonly generation: number;
  readonly isPending: boolean;
}

/**
 * What a replacement generation's target is now: ready, still awaited, or gone before a child named it. `generation` is
 * the one that answers, a later one than asked for while the conversation went on through every replacement since.
 */
export type PipeTargetLookup =
  | { readonly kind: "waiting" }
  | { readonly kind: "gone" }
  | { readonly kind: "target"; readonly target: PipeTarget | undefined; readonly generation: number };

export interface PipeSession {
  /** The current launcher has asked for relayed input. */
  isReady?(seat: SeatName): boolean;
  target?(seat: SeatName): PipeTarget | undefined;
  /** Whether the program is being replaced and awaits a fresh target, so inbox messages are not offered yet. */
  isTargetPending?(seat: SeatName): boolean;
  /** Why the seat's launcher is demonstrably not asking for input, if it is not. */
  launcherRefusal?(
    seat: SeatName,
  ): { readonly reason: string; readonly failureKind: "launcher-not-asking" } | undefined;
  targetSnapshot?(seat: SeatName): PipeTargetSnapshot;
  targetForGeneration?(seat: SeatName, generation: number): PipeTargetLookup;
  /**
   * Writes one message as a turn of its own under `uuid`; `isNow` sends it ahead of the running turn, and `isProgram`
   * tells the program, where its profile says how, that no person wrote it.
   */
  send(seat: SeatName, message: PipeMessageLine): Promise<PipeWrite>;
  /** Writes the program's request to take back the queued message of that uuid. */
  cancel(
    seat: SeatName,
    uuid: string,
    options: { readonly target: PipeTarget | undefined },
  ): Promise<PipeWrite>;
  /** Writes the program's request to stop its running turn. */
  interrupt(seat: SeatName): Promise<PipeWrite>;
  /**
   * The tool uses the seat's transcript shows the running turn started and not yet ended, among those the program's
   * profile can move to the background; none when it names no line to move one.
   */
  running(seat: SeatName, options: { readonly target: PipeTarget | undefined }): readonly string[];
  /** Writes the program's request to move a running tool use to the background, so a message sent now runs at once. */
  detach(
    seat: SeatName,
    toolUse: string,
    options: { readonly target: PipeTarget | undefined },
  ): Promise<PipeWrite>;
  /**
   * Asks the program to stop one background task and answers what the program said. The running turn is left alone,
   * and the program tells its caller of the task's end itself.
   */
  stopTask(seat: SeatName, task: string): Promise<PipeTaskStop>;
  /**
   * Whether the program said it began the message sent under `uuid`. Its transcript has the message's record only once
   * a command it runs itself is over, as a `/compact` is minutes later, so the record's absence is no wait.
   */
  hasBegun(seat: SeatName, uuid: string): boolean;
  /** Where the seat's transcript ends now: a read from it sees only what is written after. */
  mark(seat: SeatName): PipeMark;
  /** What the transcript shows past `from` of the messages watched, and where the read ended. */
  read(seat: SeatName, watch: PipeWatch): PipeRead;
}

export interface PipeMessageLine {
  readonly text: string;
  readonly uuid: string;
  readonly isNow: boolean;
  readonly isProgram?: boolean | undefined;
  readonly target?: PipeTarget | undefined;
}

/** What a line no launcher took yet waits for. */
export type PipeLineWait = "launcher-busy" | "launcher-not-asking";

/**
 * What became of a line. `written`: the launcher wrote it; `unconfirmed`: it was handed over and the launcher never
 * said, so it may have gone; both carry how long the program takes to show what it did with a line, and how long its
 * words must wait untaken in the program's queue before they count as queued mid-turn. `notTaken`: no
 * launcher took it, so nothing reached the program; with `wait`, the same line may go in later, and the wait says what
 * for (`launcher-busy`, `launcher-not-asking`). `noLine`: the program's profile names no such line.
 */
export type PipeWrite =
  | { readonly kind: "written"; readonly settleMs: number; readonly queuedAfterMs: number }
  | { readonly kind: "unconfirmed"; readonly settleMs: number; readonly queuedAfterMs: number }
  | {
      readonly kind: "notTaken";
      readonly reason: string;
      readonly wait?: PipeLineWait | undefined;
      /** The launcher gave the line back until what runs before it is through, so it goes in after that. */
      readonly isHandedBack?: true | undefined;
    }
  | { readonly kind: "noLine" };

/**
 * What became of a request to stop one task. `unsupported`: the seat's launcher takes no such request; `refused`: the
 * program said no; `unsent`: the request never reached it; `unconfirmed`: it did, and no answer came.
 */
export type PipeTaskStop =
  | { readonly kind: "stopped" }
  | {
      readonly kind: "unsupported" | "refused" | "unsent" | "unconfirmed";
      readonly detail: string;
    };

/** An opaque place in the seat's transcript. */
export interface PipeMark {
  readonly path: string | undefined;
  readonly offset: number;
}

export interface PipeWatch {
  readonly from: PipeMark;
  readonly uuids: readonly string[];
  readonly texts: readonly string[];
  readonly uuidOnly?: readonly string[] | undefined;
  readonly isPinnedToPath?: true;
}

/**
 * Of the uuids watched: those a turn of their own began on (`started`), those the running turn took in (`absorbed`)
 * and those the program let go unrun (`dropped`); of the texts watched, those that wait in the program's queue; how
 * many records said a message entered the program's queue, naming neither its words nor its uuid (`queuedUnnamed`),
 * as Claude Code writes a prompt it queues; and how many said one left it, naming none (`dequeued`).
 */
export interface PipeRead {
  readonly mark: PipeMark;
  readonly started: ReadonlySet<string>;
  readonly absorbed: ReadonlySet<string>;
  readonly dropped: ReadonlySet<string>;
  readonly withdrawn?: ReadonlySet<string>;
  readonly uncertain?: ReadonlySet<string>;
  readonly queued: ReadonlySet<string>;
  readonly queuedUuids?: ReadonlySet<string>;
  readonly queuedUnnamed: number;
  readonly dequeued: number;
}
