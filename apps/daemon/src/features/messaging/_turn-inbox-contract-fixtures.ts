import type { InboxMessageAnswer } from "@seatd/protocol/inbox";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { TurnInboxRepository } from "./turn-inbox.repository.ts";
import type { PipeFacts, StoredTurnMessage, TerminalFacts } from "./turn-inbox.types.ts";
import { storedAnswerOf } from "./turn-inbox-answers.service.ts";

function seatName(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`contract seat name ${raw} is not canonical`);
  }
  return parsed.value;
}

/** When the contract's messages are admitted, and the start of the seat's run they were sent to. */
const ADMITTED_AT = 1000;

interface MessageOptions {
  readonly seat?: SeatName;
  readonly id?: string;
  readonly admittedAt?: number;
}

export type CreateTurnInboxRepository = () => TurnInboxRepository;

export const RUN = 900;
export const LATER = 2000;
export const FINAL_AT = 5000;
export const SEAT = seatName("builder-a");
export const OTHER_SEAT = seatName("builder-b");

export const TERMINAL_WAITING: TerminalFacts = {
  kind: "terminal",
  nowOrder: 0,
  isInterrupted: false,
  typedPieces: 0,
  attempts: 0,
};

export const PIPE_WAITING: PipeFacts = {
  kind: "pipe",
  uuid: "7f1c8a52-1f0e-4c7e-9a43-0d2f4b6e8c11",
  phase: "waiting",
  isNow: false,
  write: "none",
};

/** A message just admitted: stored at `waiting` with its `accepted`, nothing of it marked yet. */
export function messageFor(messageId: string, options: MessageOptions = {}): StoredTurnMessage {
  const { seat = SEAT, id = `key-${messageId}`, admittedAt = ADMITTED_AT } = options;
  return {
    messageId,
    seat,
    id,
    origin: "socket",
    sender: "chat-app",
    text: "Ship it.\nAttachment saved at /tmp/photo.png — open it with the Read tool.",
    sent: { text: "Ship it.", attachments: [{ path: "/tmp/photo.png", name: "photo.png" }] },
    textHash: `sha256-of-${messageId}`,
    run: RUN,
    stage: "waiting",
    answers: [storedAnswerOf({ id, receipt: "accepted", ahead: 0, from: "chat-app" })],
    seam: TERMINAL_WAITING,
    admittedAt,
    updatedAt: admittedAt,
    finalAt: undefined,
  };
}

/** The same message, ended by `answer` at `at`, `FINAL_AT` unless given. */
export function endedWith(
  message: StoredTurnMessage,
  ending: { readonly answer: InboxMessageAnswer; readonly at?: number },
): StoredTurnMessage {
  const { answer, at = FINAL_AT } = ending;
  return {
    ...message,
    stage: "final",
    answers: [...message.answers, storedAnswerOf(answer)],
    updatedAt: at,
    finalAt: at,
  };
}

export function idsOf(messages: readonly StoredTurnMessage[]): readonly string[] {
  return messages.map((message) => message.messageId);
}
