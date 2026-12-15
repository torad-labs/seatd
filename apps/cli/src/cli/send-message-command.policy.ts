import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { type CommandTokens, operandAt } from "./command-tokens.policy.ts";
import { type MessageText, messageTextOf } from "./message-text.policy.ts";

export interface SendMessageCommand {
  readonly name: "sendMessage";
  readonly seat: string;
  readonly text: MessageText;
  readonly isWait: boolean;
  readonly idempotencyKey: string | undefined;
  readonly delivery?: "terminal";
  /** The text is the caller's own turn, typed as written: newlines kept, no sender stamp, through the terminal. */
  readonly verbatim?: true;
  /** The work the message asks for, which becomes the running seat's current work (`seat-done`). */
  readonly workId?: string;
}

export function buildSendMessageCommand(tokens: CommandTokens): Result<SendMessageCommand, string> {
  const delivery = tokens.values.get("--delivery");
  if (delivery !== undefined && delivery !== "terminal") {
    return err("--delivery must be terminal");
  }
  const command: SendMessageCommand = {
    name: "sendMessage",
    seat: operandAt(tokens, 0),
    text: messageTextOf(tokens),
    isWait: tokens.switches.has("--wait"),
    idempotencyKey: tokens.values.get("--idempotency-key"),
  };
  let built = command;
  if (delivery !== undefined) {
    built = { ...built, delivery };
  }
  if (tokens.switches.has("--verbatim")) {
    built = { ...built, verbatim: true };
  }
  const workId = tokens.values.get("--work-id");
  if (workId !== undefined) {
    built = { ...built, workId };
  }
  return ok(built);
}
