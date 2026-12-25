import { INBOX_REFUSAL, type InboxAnswer, type InboxRequest } from "@seatd/protocol/inbox";
import { replayFromStore } from "./turn-queue-admission.service.ts";
import { deliver } from "./turn-queue-answers.service.ts";
import type { AnsweringState, InboxFollower } from "./turn-queue-state.service.ts";

type QueueRequest = Exclude<InboxRequest, { readonly kind: "hello" }>;
type RequestState = AnsweringState & { readonly isDetached: boolean; readonly isEnded: boolean };

function goneAnswer(request: QueueRequest): InboxAnswer {
  const refusal = { receipt: "refused", reason: "seat-gone" } as const;
  switch (request.kind) {
    case "cancel":
      return { ...refusal, cancel: request.id };
    case "now":
      return { ...refusal, now: request.id };
    case "stop":
      return { ...refusal, stop: true };
    case "stopTask":
      return { ...refusal, stopTask: request.task };
    case "pending":
      return { ...refusal, pending: true };
    default:
      return { ...refusal, id: request.id };
  }
}

function acceptsRequest(
  context: { readonly state: RequestState; readonly follower: InboxFollower },
  request: InboxRequest,
): request is QueueRequest {
  const { state, follower } = context;
  if (state.isDetached || request.kind === "hello") {
    return false;
  }
  if (state.isEnded || state.isCurrent?.() === false) {
    const hasReplayed =
      (request.kind === "status" && replayFromStore(state, { id: request.id, follower })) ||
      (request.kind === "message" &&
        replayFromStore(state, { id: request.id, text: request.text, follower }));
    if (!hasReplayed) {
      deliver(state, follower, goneAnswer(request));
    }
    return false;
  }
  if (request.kind === "message" && state.isClosing?.() === true) {
    // A message the queue already took answers as before; a new one is refused, never typed into a run that is ending.
    if (!replayFromStore(state, { id: request.id, text: request.text, follower })) {
      deliver(state, follower, {
        id: request.id,
        receipt: "refused",
        reason: INBOX_REFUSAL.seatClosing,
        detail: "the seat's run recorded its Done and is ending; nothing was typed",
      });
    }
    return false;
  }
  return true;
}

export { acceptsRequest, type QueueRequest };
