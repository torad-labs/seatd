import type { InboxRequest } from "@seatd/protocol/inbox";
import type { PipeTarget } from "#kernel/pipe-target.ts";
import { type PipeMessage, type PipeState, pipeFactsOf } from "./pipe-queue-state.service.ts";
import type { PipeFacts, StoredTurnMessage } from "./turn-inbox.types.ts";
import { identityOf, restoreAnswers } from "./turn-queue-rebuild.service.ts";
import type { StoredIdentity } from "./turn-queue-state.service.ts";

/** A new message. Its first line goes in under its `messageId`; a Send now gives it another uuid. */
function newMessage(
  request: Extract<InboxRequest, { kind: "message" }>,
  stored: StoredIdentity,
  target?: PipeTarget,
  targetGeneration?: number,
): PipeMessage {
  const message: PipeMessage = {
    id: request.id,
    text: request.text,
    from: request.from,
    stored,
    finalAt: undefined,
    uuid: stored.messageId,
    target,
    targetGeneration,
    offeredFor: { target, targetGeneration },
    phase: "waiting",
    status: "waiting",
    isNow: false,
    shouldRetryPromotion: false,
    shouldInterrupt: false,
    isProgram: request.isProgram,
    unconfirmedUntil: undefined,
    isRestoredInSession: false,
    ownMark: undefined,
    queuedSince: undefined,
    queuedAfterMs: 0,
    cancel: undefined,
    dequeue: "none",
    nowAsker: undefined,
    write: "none",
    handedAt: undefined,
    cancelIntent: "cancel",
    takenBack: undefined,
    answers: [],
    followers: new Set(),
    hold: undefined,
    isWatched: false,
    seam: (): PipeFacts => pipeFactsOf(message),
  };
  return message;
}

/**
 * Whether a row's line was handed to the launcher by the last daemon, with the transcript mark kept before it went,
 * and no cancel was under way: the program may have it, so the next daemon judges it from the transcript and never
 * hands it over again.
 */
function isHandedLine(row: Pick<StoredTurnMessage, "seam">): boolean {
  const { seam } = row;
  return (
    seam.kind === "pipe" &&
    (seam.phase === "sending" || seam.phase === "inSession" || seam.isPromoting === true) &&
    seam.write !== "none" &&
    seam.mark !== undefined
  );
}

/**
 * A handed line goes back in the session, to be read first from its own mark. One the launcher never said it wrote is
 * judged at that read: the program had the whole restart to show it, so a transcript silent about it leaves it
 * uncertain.
 */
function backInSession(state: PipeState, message: PipeMessage, seam: PipeFacts): void {
  message.phase = "inSession";
  message.status = "entering";
  message.write = seam.write;
  message.shouldRetryPromotion = seam.isPromoting === true;
  message.handedAt = seam.mark;
  message.isRestoredInSession = true;
  message.ownMark = seam.mark;
  if (seam.write !== "written") {
    message.unconfirmedUntil = state.clock.now();
  }
}

/** The queue a restarted daemon opens for a run: its waiting rows, and the lines the last daemon handed over. */
function restoreMessages(state: PipeState, rows: readonly StoredTurnMessage[]): void {
  for (const row of rows) {
    const { seam } = row;
    if (seam.kind !== "pipe") {
      throw new Error("a pipe queue cannot restore a terminal row");
    }
    const message = newMessage(
      {
        kind: "message",
        id: row.id,
        text: row.text,
        from: row.sender,
        isProgram: seam.isProgram,
      },
      identityOf(row),
    );
    if (restoreAnswers(message, { row, logger: state.logger })) {
      message.uuid = seam.uuid;
      message.target = seam.target;
      message.targetGeneration = seam.targetGeneration;
      message.isNow = seam.isNow;
      if (isHandedLine(row)) {
        backInSession(state, message, seam);
      }
      state.messages.push(message);
      state.byId.set(message.id, message);
    }
  }
}

export { isHandedLine, newMessage, restoreMessages };
