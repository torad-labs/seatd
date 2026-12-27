import type { Logger } from "#kernel/logger.port.ts";
import type { StoredTurnMessage, WallMs } from "./turn-inbox.types.ts";
import { answerOf } from "./turn-inbox-answers.service.ts";
import type { AnsweredMessage, StoredIdentity } from "./turn-queue-state.service.ts";

function identityOf(row: StoredTurnMessage): StoredIdentity {
  return { messageId: row.messageId, textHash: row.textHash, admittedAt: row.admittedAt };
}

function restoreAnswers(
  message: AnsweredMessage,
  context: { readonly row: StoredTurnMessage; readonly logger: Logger },
): boolean {
  const { row, logger } = context;
  try {
    message.answers = row.answers.map(answerOf);
  } catch (error) {
    let errorType: string = typeof error;
    if (error instanceof Error) {
      errorType = error.name;
    }
    logger.error("the inbox could not restore a row's answers", {
      seat: row.seat,
      id: row.id,
      errorType,
    });
    return false;
  }
  const held = message.answers.findLast((answer) => answer.receipt === "held");
  if (held !== undefined) {
    message.hold = { reason: held.reason, since: held.since };
  }
  return true;
}

function forgetOver<Message extends AnsweredMessage>(
  state: {
    readonly messages: Message[];
    readonly byId: Map<string, Message>;
  },
  cutoff: WallMs,
): void {
  const kept: Message[] = [];
  for (const message of state.messages) {
    if (message.finalAt !== undefined && message.finalAt <= cutoff) {
      state.byId.delete(message.id);
    } else {
      kept.push(message);
    }
  }
  state.messages.length = 0;
  for (const message of kept) {
    state.messages.push(message);
  }
}

export { forgetOver, identityOf, restoreAnswers };
