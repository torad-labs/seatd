import type { RequestAnswer } from "./pipe-open-turn.policy.ts";
import type { ReplacedBy, UnstartedEnding } from "./pipe-open-turn-words.policy.ts";
import type { PipeChild } from "./pipe-run.types.ts";

/* What the watch of a pipe seat's open turn (`pipe-open-turn.service.ts`) offers those who drive the seat. */

interface AttachChildOptions {
  readonly failedSwitch?: { readonly line: string; readonly model: string } | undefined;
  /** What replaced the stopped program, to word what Desktop is told of what it left open; a model change if unsaid. */
  readonly replacedBy?: ReplacedBy | undefined;
  /** Lines Desktop is given after what the stopped program left is closed, before the new program's own output. */
  readonly openingLines?: readonly string[] | undefined;
  /** Whether the new program is given what `askedAgain` answers, the requests its predecessor left it can answer too. */
  readonly isAskedAgain?: boolean | undefined;
  /** Lines the new program owes Desktop until `payOwed` is called, written before whatever follows it if never. */
  readonly owed?: readonly string[] | undefined;
}

interface OpenTurnWatch {
  onChildLine(line: string): void;
  onControlLine(line: string, isPassed: boolean): void;
  isAsked(line: string): boolean;
  /** Desktop's request `line` went to the program; `answer` says what is done once the program answers it. */
  onAccepted(line: string, answer: RequestAnswer): void;
  /** A user message went to the running program: its text, or as much of it as has gone, when known. */
  onUserLine(text?: string, isTranslated?: boolean): Uint8Array | undefined;
  /** Answers Desktop's request `line` with an error saying `reason`, for the running program, which then owes it none. */
  rejectControl(line: string, reason: string): void;
  onHeldUnwritten(line: string, isTerminal: boolean): void;
  isTurnOpen(): boolean;
  hasTurnStarted(): boolean;
  /** The current translator acknowledged the in-order queue boundary after writing its results. */
  confirmDrained(): void;
  /** Tells `listener` the uuid of each message the running program says it began, from now on. */
  onMessageBegun(listener: (uuid: string) => void): void;
  /** The messages the running program began that are not over. */
  begunMessages(): readonly string[];
  /** Whether a switch would discard a message queued behind the turn it stops. */
  hasQueuedMessages(): boolean;
  /** The messages written so far. The answer is called once the program answered something written after them. */
  onceRead(): () => void;
  /** Waits until no turn is open: true then, false once `signal` aborts first. */
  waitUntilIdle(options?: { readonly signal?: AbortSignal }): Promise<boolean>;
  /** Waits until no turn is open and the program does not say that it runs one. */
  waitUntilStill(): Promise<void>;
  clearProgramRequest(requestId: string): void;
  /** Relays `child`'s output once its predecessor's has ended, closing what the predecessor left open. */
  attach(child: PipeChild, options?: AttachChildOptions): void;
  /**
   * Desktop's requests the running program is to be given, since the program it replaced stopped before it answered
   * them: known once that program's output is read. Undefined when that one owed nothing.
   */
  askedAgain(): Promise<readonly string[]> | undefined;
  /** What writes what the running program owes Desktop, unless written already; undefined when it owes nothing. */
  payOwed(): (() => void) | undefined;
  /** If replacement fails, drain the old child, settle its open requests and answer the switch before resolving. */
  endUnstarted(line: string, ending: UnstartedEnding): Promise<void>;
  /** Waits for the active child's stdout relay (bounded after exit) and all queued writes to drain to Desktop. */
  drain(): Promise<void>;
  /** Waits until the running program's output is read, bounded once it has ended. */
  untilOutputRead(): Promise<void>;
  /** The same, but at once unless it still owes an answer to a request of Desktop's whose line `isAwaited` names. */
  untilAnswersRead(isAwaited: (line: string) => boolean): Promise<void>;
}

export type { AttachChildOptions, OpenTurnWatch };
