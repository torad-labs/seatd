import { answerCommand } from "../commands/answer.handler.ts";
import {
  interruptCommand,
  sendKeyCommand,
  sendKeysCommand,
  typeCommand,
} from "../commands/keyboard.handler.ts";
import { resizeCommand } from "../commands/resize.handler.ts";
import { signalCommand } from "../commands/signal.handler.ts";
import { submitDraftCommand } from "../commands/submit-draft.handler.ts";
import type { CommandContext } from "./command-context.types.ts";
import type { CommandOf } from "./command-line.policy.ts";

/** The commands that act on one seat's terminal or process, and the answer a pipe seat is given. */
type KeyboardCommand = CommandOf<
  "sendKey" | "sendKeys" | "type" | "interrupt" | "signal" | "submitDraft" | "resize" | "answer"
>;

/** Runs one of them. */
export function runKeyboard(command: KeyboardCommand, context: CommandContext): Promise<number> {
  switch (command.name) {
    case "resize":
      return resizeCommand(command, context);
    case "answer":
      return answerCommand(command, context);
    case "submitDraft":
      return submitDraftCommand(command, context);
    case "sendKey":
      return sendKeyCommand(command, context);
    case "sendKeys":
      return sendKeysCommand(command, context);
    case "type":
      return typeCommand(command, context);
    case "signal":
      return signalCommand(command, context);
    default:
      return interruptCommand(command, context);
  }
}
