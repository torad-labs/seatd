import { resolveCommandName } from "./command-alias.policy.ts";
import { COMMAND_SPECS, isCommandName, isFlagToken } from "./command-spec.policy.ts";

/** What a command whose operands end in the sender's own words takes before those words. */
interface MessageHead {
  readonly operandCount: number;
  readonly valueFlags: readonly string[];
}

/** `inbox send <seat>`: its operands are the action and the seat. */
const INBOX_SEND: MessageHead = { operandCount: 2, valueFlags: ["--id", "--from"] };

/** The command and the operands read so far, on a line read from its start. */
interface LineRead {
  readonly command: string | undefined;
  readonly operands: readonly string[];
}

function messageHeadOf({ command = "", operands }: LineRead): MessageHead | undefined {
  if (command === "inbox" && operands[0] === "send") {
    return INBOX_SEND;
  }
  const name = resolveCommandName(command);
  if (!(isCommandName(name) && COMMAND_SPECS[name].isVariadic)) {
    return undefined;
  }
  const spec = COMMAND_SPECS[name];
  return { operandCount: spec.operands.length, valueFlags: spec.valueFlags };
}

/** The flags that take the next word as their value, of a command whose operands end in a message's text. */
function messageValueFlagsOf(read: LineRead): readonly string[] {
  return messageHeadOf(read)?.valueFlags ?? [];
}

/**
 * True when `word` is the first word of a message's text: a word that is not a `--` option, arriving after
 * every operand the command takes before it (the seat). From there every word is the sender's: `-h` is text
 * like any other, and neither a global option nor `--remote` is read. A command that takes its text at once
 * (`done`) still answers a `-h` that comes first with help.
 */
function startsMessageText(word: string, read: LineRead): boolean {
  const head = messageHeadOf(read);
  if (head === undefined || isFlagToken(word) || (word === "-h" && read.operands.length === 0)) {
    return false;
  }
  return read.operands.length >= head.operandCount;
}

export { messageValueFlagsOf, startsMessageText };
