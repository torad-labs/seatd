import type { InboxActionAnswer } from "@seatd/protocol/inbox";
import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { PipeTarget } from "#kernel/pipe-target.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { AdmissionTarget } from "./pipe-queue-targets.policy.ts";
import type { PipeSession } from "./pipe-session.port.ts";
import type { PipeFacts, TranscriptMark } from "./turn-inbox.types.ts";
import type { AnsweredMessage, AnsweringState, StoringDeps } from "./turn-queue-state.service.ts";

/**
 * Where a pipe seat's message is (docs/harness-profiles.md). `waiting`: in seatd, not yet written. `sending`: its
 * line is being handed to the launcher. `inSession`: written into the program's input, and not yet seen taken.
 * `cancelling`: the program was asked to take it back, and the transcript is being read for what it did. `done`: it
 * was entered, or it ended.
 */
export type PipePhase = "waiting" | "sending" | "inSession" | "cancelling" | "done";

/**
 * Whether the program was seen acting on a cancel: `none` while no cancel is written; `watching` from just before
 * its line goes; `seen` once a read after that showed a message leave the program's queue, which ends the wait.
 */
export type PipeDequeue = "none" | "watching" | "seen";

/** Whoever waits for an action's answer. */
export interface PipeAsker {
  answer(answer: InboxActionAnswer): void;
}

/** A cancel or a Send now written for a message, being judged, and the action's answer once it is. */
export interface PipeCancel extends PipeAsker {
  /** When the program has had time to show what it did: silence counts as withdrawn only for a native child. */
  readonly judgeAt: number;
}

/**
 * How far its line got to the launcher, as its row keeps it: `handed` is stored
 * before the line is offered, `written` or `unconfirmed` once the launcher answers.
 */
export type PipeLineWrite = "none" | "handed" | "written" | "unconfirmed";

export interface PipeMessage extends AnsweredMessage {
  /** The uuid its line went in under; a Send now sends it again under a new one. */
  uuid: string;
  /** The child this line was first offered to, including any UUID-cancel capability. */
  target: PipeTarget | undefined;
  /** The replacement generation this line was admitted under, which says which program may take it. */
  targetGeneration: number | undefined;
  /** Whom it was for before its line was last offered, and is again if that line comes back unwritten. */
  offeredFor: AdmissionTarget;
  phase: PipePhase;
  /** It goes, or went again, ahead of the running turn. */
  isNow: boolean;
  /** Retry only an unwritten request, never a line the launcher may have accepted. */
  shouldRetryPromotion: boolean;
  shouldInterrupt: boolean;
  /** A program wrote it, so its line says it is no person's. */
  readonly isProgram: boolean | undefined;
  /** The launcher was handed its line and never said it wrote it, by then: past it, seatd cannot tell. */
  unconfirmedUntil: number | undefined;
  /** A restarted daemon put it back in the session from the row's mark, so its line is never handed again. */
  isRestoredInSession: boolean;
  /**
   * Where a restored line's own read of the transcript has reached: from its row's mark on, by its uuid alone, record
   * by whole record, until it is judged. Undefined for a line this daemon handed over, read with the others.
   */
  ownMark: TranscriptMark | undefined;
  /** When the transcript first showed its words waiting in the program's queue; undefined while it has not. */
  queuedSince: number | undefined;
  /** How long its words wait untaken before they count as queued mid-turn (the program's profile). */
  queuedAfterMs: number;
  cancel: PipeCancel | undefined;
  dequeue: PipeDequeue;
  /** A Send now's answer, written once its line is. */
  nowAsker: PipeAsker | undefined;
  /** How far its line, under its uuid now, got to the launcher. */
  write: PipeLineWrite;
  /** Where the transcript ended before its line was handed over; undefined while none was. */
  handedAt: TranscriptMark | undefined;
  /** What the cancel written for it asks, while it is `cancelling`: a cancel that joins a Send now takes it over. */
  cancelIntent: "cancel" | "now";
  /** What the action that asked it back came to, which an action asked meanwhile waits for. */
  takenBack: Promise<InboxActionAnswer> | undefined;
}

export interface PipeQueueDeps extends StoringDeps {
  readonly seat: SeatName;
  readonly session: PipeSession;
  readonly clock: Clock;
  readonly logger: Logger;
  /** Whether the daemon serves: nothing is written while it does not. */
  isReady(): boolean;
}

export interface PipeState extends PipeQueueDeps, AnsweringState {
  readonly closingReader: ReturnType<PipeSession["closingReader"]>;
  readonly messages: PipeMessage[];
  readonly byId: Map<string, PipeMessage>;
  /** The pass in flight, which an action waits for, and whether something asked for another meanwhile. */
  busy: Promise<void> | undefined;
  isDirty: boolean;
  deadline: TimerId | undefined;
  isEnded: boolean;
  isDetached: boolean;
  /** Until then, a launcher that has not asked for input may just be starting, or registering again. */
  readonly launcherWaitUntil: number;
  /** Every line goes to the launcher one at a time, since it takes one line of a seat at a time. */
  writing: Promise<unknown>;
  /** Where the transcript was read to, while a message is in the session; undefined while none is. */
  mark: TranscriptMark | undefined;
  /** The next quick look while a cancel is judged; undefined while none is set. */
  cancelLook: TimerId | undefined;
  /** Reads the transcript often until every cancel written is judged, so a re-send follows the program at once. */
  lookSoon(): void;
}

/** What a pipe message's row keeps of its seam. */
export function pipeFactsOf(message: PipeMessage): PipeFacts {
  return {
    kind: "pipe",
    uuid: message.uuid,
    target: message.target,
    ...(message.targetGeneration !== undefined && { targetGeneration: message.targetGeneration }),
    phase: message.phase,
    isNow: message.isNow,
    ...((message.shouldRetryPromotion ||
      (message.phase === "cancelling" && message.cancelIntent === "now")) && {
      isPromoting: true,
    }),
    isProgram: message.isProgram,
    mark: message.handedAt,
    write: message.write,
  };
}
