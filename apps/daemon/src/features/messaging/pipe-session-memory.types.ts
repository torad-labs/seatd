/* The memory Claude Code session's shapes (`pipe-session.memory.ts`): what a test drives, the lines it is written and what it keeps. */

import type { PipeTarget } from "#kernel/pipe-target.ts";

/** How the launcher takes a line: it writes it, hands it on unconfirmed (and it arrives or not), or takes none. */
type LauncherMode = "written" | "unconfirmed" | "unconfirmedLost" | "notTaken" | "handedBack" | "inputClosed";

type Fact =
  | { readonly kind: "started" | "absorbed" | "dropped"; readonly uuid: string }
  /** A message entered the program's queue; `text` is its words where the program's record names them. */
  | { readonly kind: "queued"; readonly text: string | undefined }
  | { readonly kind: "dequeued" };

/** One line written to the program's input, as seatd wrote it. */
type WrittenLine =
  | {
      readonly kind: "message";
      readonly text: string;
      readonly uuid: string;
      readonly isNow: boolean;
      readonly isProgram?: boolean | undefined;
      readonly target?: PipeTarget | undefined;
    }
  | { readonly kind: "cancel"; readonly uuid: string }
  | { readonly kind: "stopTask"; readonly task: string }
  | { readonly kind: "detach"; readonly toolUse: string }
  | { readonly kind: "interrupt" };

interface Queued {
  readonly uuid: string;
  readonly text: string;
}

interface SessionState {
  isWorking: boolean;
  isPriorityQueued: boolean;
  /** The next message to an idle session shows its enqueue now and its turn's record only on `startDelayed`. */
  isStartDelayed: boolean;
  delayedStart: Queued | undefined;
  mode: LauncherMode;
  hasLines: boolean;
  isDequeueShown: boolean;
  isQueuedWordsShown: boolean;
  isCancelRemovalShown: boolean;
  isCancelIgnored: boolean;
  isSilent: boolean;
  cancelAnswerHeld: Promise<void> | undefined;
  target: PipeTarget | undefined;
  isTargetPending: boolean;
  /** The launcher has asked for input since the daemon started. */
  hasLauncherAsked: boolean;
  readonly tools: string[];
  readonly queue: Queued[];
  readonly facts: Fact[];
  readonly lines: WrittenLine[];
  readonly ran: string[];
}

/** What a test drives on the memory session, beside the port the inbox sees. */
interface PipeSessionMemoryControls {
  /** A turn runs, as on a message of Desktop's own. */
  startTurn(): void;
  /** The running turn's next tool step: it takes in every waiting message. */
  toolStep(): void;
  /** The running turn ends: the next waiting message starts a turn of its own. */
  endTurn(): void;
  /** The desk's Stop that clears the queue: every waiting message is dropped unrun. */
  clearQueue(): void;
  /**
   * The next message to an idle session writes its enqueue at once and the record of the turn it starts only on
   * `startDelayed`, as Claude Code writes the enqueue a moment before the turn's user record, and minutes before the
   * record of a command it runs itself. The launcher says at once that the program began it.
   */
  delayNextStart(): void;
  queuePriority(): void;
  startDelayed(): void;
  setLauncher(mode: LauncherMode): void;
  /** Whether a message leaving the queue shows in the transcript; a program that writes none shows nothing. */
  setShowsDequeue(isShown: boolean): void;
  /**
   * Whether the enqueue a message writes names its words. Claude Code 2.1.330 writes a prompt's enqueue with none
   * (read from real transcripts on November 27, 2026); a program that names them shows which message waits.
   */
  setShowsQueuedWords(isShown: boolean): void;
  /** A message of the desk's own reaches the session, which queues it: an enqueue that names no message. */
  deskQueues(): void;
  /**
   * Whether a cancel also writes the removal Claude Code 2.1.330 writes for it (`remove`, `cleared_on_cancel`), which
   * the profile reads as the message dropped unrun, as a Stop at the desk is read.
   */
  setShowsCancelRemoval(isShown: boolean): void;
  /** The program leaves its queue untouched and writes nothing when a cancel arrives. */
  setIgnoresCancel(isIgnored: boolean): void;
  /** The program accepts input lines without writing any transcript records or stopping on interrupt. */
  setSilent(isSilent: boolean): void;
  /**
   * The next cancel acts on the session at once, writing what it writes, but its answer, the launcher saying it wrote
   * the line, waits until the returned release: the moment Claude Code has already acted and seatd does not know yet.
   */
  holdNextCancelAnswer(): () => void;
  /** The running turn starts a tool use, which runs until it ends or is moved to the background. */
  runTool(toolUse: string): void;
  endTool(toolUse: string): void;
  /** Whether the program's profile names the lines; without it nothing is written. */
  setHasLines(hasLines: boolean): void;
  /** The child new lines target, as the daemon's pipe target book would report. */
  setTarget(target: PipeTarget | undefined): void;
  /** Whether the daemon is between replacements and awaits a fresh target. */
  setTargetPending(isPending: boolean): void;
  /** Whether the launcher has asked for input since the daemon started; it has, unless a test says otherwise. */
  setLauncherAsked(hasAsked: boolean): void;
  /** The lines written to the program's input, in order. */
  written(): readonly WrittenLine[];
  /** The words of every message that started a turn or was taken into one, in order. */
  ran(): readonly string[];
  /** The words waiting in the program's queue. */
  waiting(): readonly string[];
  isWorking(): boolean;
}

export type { Fact, LauncherMode, PipeSessionMemoryControls, Queued, SessionState, WrittenLine };
