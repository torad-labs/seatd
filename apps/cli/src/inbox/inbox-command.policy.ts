import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { splitAtTerminator } from "../cli/command-tokens.policy.ts";
import { takeGlobalOptions } from "../cli/global-options.policy.ts";
import { extraHelpWordReason, helpExtraWordOf } from "../cli/help-topic.policy.ts";
import type { ColorChoice } from "../style/look.policy.ts";

/*
 * Pure argv parser for `seatd inbox <action> ...` (docs/harness-profiles.md).
 */

type InboxAction = "send" | "pending" | "status" | "cancel" | "now" | "stop";

interface InboxDrawing {
  readonly isJson: boolean;
  readonly color: ColorChoice;
}

interface InboxHelp extends InboxDrawing {
  readonly isHelp: true;
}

interface InboxCommandFailure extends InboxDrawing {
  readonly reason: string;
}

interface InboxCommand extends InboxDrawing {
  readonly action: InboxAction;
  readonly seat: string;
  readonly messageId: string | undefined;
  readonly fromLabel: string | undefined;
  readonly isProgram: boolean;
  readonly isNow: boolean;
  readonly isWaiting: boolean;
  readonly textWords: readonly string[];
  readonly root: string | undefined;
}

const INBOX_VALUE_OPTIONS: ReadonlySet<string> = new Set(["--id", "--from"]);
const ACTIONS: ReadonlySet<string> = new Set(["send", "pending", "status", "cancel", "now", "stop"]);
/** The actions that name one message: a seat and the message's id. */
const MESSAGE_ACTIONS: ReadonlySet<string> = new Set(["status", "cancel", "now"]);

function isInboxAction(word: string): word is InboxAction {
  return ACTIONS.has(word);
}

/** A word that reads as an option. A seat whose name starts with a dash is named after `--`. */
function isDashWord(word: string): boolean {
  return word.startsWith("-") && word.length > 1;
}

interface ScannedSend {
  readonly seat: string;
  readonly messageId: string | undefined;
  readonly fromLabel: string | undefined;
  readonly isProgram: boolean;
  readonly isNow: boolean;
  readonly isWaiting: boolean;
  readonly textWords: readonly string[];
}

function inlineOrNext(
  word: string,
  prefix: string,
  nextWord: string | undefined,
): { readonly value: string | undefined; readonly consumed: number } {
  if (word.startsWith(prefix)) {
    return { value: word.slice(prefix.length), consumed: 0 };
  }
  return { value: nextWord, consumed: 1 };
}

function parseSendFlag(
  word: string,
  nextWord: string | undefined,
  state: {
    id: string | undefined;
    from: string | undefined;
    isProgram: boolean;
    isNow: boolean;
    isWaiting: boolean;
  },
): { readonly consumed: number } | { readonly error: string } {
  if (word === "--now") {
    state.isNow = true;
    return { consumed: 0 };
  }
  if (word === "--program") {
    state.isProgram = true;
    return { consumed: 0 };
  }
  if (word === "--wait") {
    state.isWaiting = true;
    return { consumed: 0 };
  }
  if (word === "--id" || word.startsWith("--id=")) {
    const taken = inlineOrNext(word, "--id=", nextWord);
    if (taken.value === undefined || taken.value.length === 0) {
      return { error: "--id needs a value" };
    }
    state.id = taken.value;
    return { consumed: taken.consumed };
  }
  if (word === "--from" || word.startsWith("--from=")) {
    const taken = inlineOrNext(word, "--from=", nextWord);
    if (taken.value === undefined || taken.value.length === 0) {
      return { error: "--from needs a value" };
    }
    state.from = taken.value;
    return { consumed: taken.consumed };
  }
  return { error: `unknown inbox send option ${word}; text starting with -- goes after --` };
}

/** Why `word` cannot stand where it is, with `operandCount` operands before it, or undefined when it can. */
function misplacedOptionOf(word: string, operandCount: number): string | undefined {
  if (operandCount === 0 && isDashWord(word) && !word.startsWith("--")) {
    return `unknown inbox send option ${word}; options are spelled --name, and a seat that starts with a dash goes after --`;
  }
  if (operandCount > 1 && word.startsWith("--") && word.length > 2) {
    return `${word} follows the message text; put options before the text, or after -- for literal text`;
  }
  return undefined;
}

function scanSendWords(words: readonly string[], tail: readonly string[]): Result<ScannedSend, string> {
  const operands: string[] = [];
  const state: {
    id: string | undefined;
    from: string | undefined;
    isProgram: boolean;
    isNow: boolean;
    isWaiting: boolean;
  } = { id: undefined, from: undefined, isProgram: false, isNow: false, isWaiting: false };

  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] ?? "";
    const misplaced = misplacedOptionOf(word, operands.length);
    if (misplaced !== undefined) {
      return err(misplaced);
    }
    if (word.startsWith("--") && word.length > 2) {
      const parsed = parseSendFlag(word, words[index + 1], state);
      if ("error" in parsed) {
        return err(parsed.error);
      }
      index += parsed.consumed;
    } else {
      operands.push(word);
    }
  }
  // Everything after `--` is an operand: the seat too, when none came before it.
  const [seat, ...textWords] = [...operands, ...tail];
  if (seat === undefined || seat.length === 0) {
    return err("inbox send needs <seat>");
  }
  return ok({
    seat,
    messageId: state.id,
    fromLabel: state.from,
    isProgram: state.isProgram,
    isNow: state.isNow,
    isWaiting: state.isWaiting,
    textWords,
  });
}

function buildActionCommand(
  action: Exclude<InboxAction, "send">,
  words: readonly string[],
  context: InboxDrawing & { readonly root: string | undefined; readonly tail: readonly string[] },
): Result<InboxCommand, string> {
  for (const word of words) {
    if (word.startsWith("--")) {
      return err(`unexpected option ${word}`);
    }
  }
  const [first] = words;
  if (first !== undefined && isDashWord(first)) {
    return err(`unexpected option ${first}`);
  }
  // After `--` every word is an operand, so a seat or an id that starts with a dash is named there.
  const operands = [...words, ...context.tail];
  let expectedCount = 1;
  if (MESSAGE_ACTIONS.has(action)) {
    expectedCount = 2;
  }
  if (operands.length !== expectedCount) {
    return err(`inbox ${action} needs ${expectedCount} operand(s); see seatd inbox --help`);
  }
  return ok({
    action,
    seat: operands[0] ?? "",
    messageId: operands[1],
    fromLabel: undefined,
    isProgram: false,
    isNow: false,
    isWaiting: false,
    textWords: [],
    root: context.root,
    isJson: context.isJson,
    color: context.color,
  });
}

function parseInboxCommand(
  argv: readonly string[],
): Result<InboxCommand | InboxHelp | undefined, InboxCommandFailure> {
  const split = splitAtTerminator(argv);
  const { head } = split;
  const tail = split.tail ?? [];
  const taken = takeGlobalOptions(head, () => undefined);
  if (!(taken.rest[0] === "inbox" || (taken.rest[0] === "help" && taken.rest[1] === "inbox"))) {
    return ok(undefined);
  }
  const drawing: InboxDrawing = { isJson: taken.isJson, color: taken.color };
  if (taken.failure !== undefined) {
    return err({ reason: taken.failure, ...drawing });
  }
  const extraHelpWord = helpExtraWordOf(taken.rest);
  if (extraHelpWord !== undefined) {
    return err({ reason: extraHelpWordReason(extraHelpWord), ...drawing });
  }
  if (taken.isHelp || taken.rest[0] === "help" || taken.rest.length === 1) {
    return ok({ isHelp: true, ...drawing });
  }
  const action = taken.rest[1] ?? "";
  if (!isInboxAction(action)) {
    return err({ reason: `unknown inbox action ${action}`, ...drawing });
  }
  const restWords = taken.rest.slice(2);
  if (action === "send") {
    const scanned = scanSendWords(restWords, tail);
    if (!scanned.ok) {
      return err({ reason: scanned.error, ...drawing });
    }
    return ok({
      action: "send",
      ...scanned.value,
      root: taken.root,
      isJson: taken.isJson,
      color: taken.color,
    });
  }
  const built = buildActionCommand(action, restWords, { ...drawing, root: taken.root, tail });
  if (!built.ok) {
    return err({ reason: built.error, ...drawing });
  }
  return ok(built.value);
}

export type { InboxAction, InboxCommand, InboxCommandFailure, InboxHelp };
export { INBOX_VALUE_OPTIONS, parseInboxCommand };
