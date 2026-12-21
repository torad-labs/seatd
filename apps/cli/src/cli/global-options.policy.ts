import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { COLOR_CHOICES, type ColorChoice } from "../style/look.policy.ts";
import { type CommandSpec, isFlagToken } from "./command-spec.policy.ts";

const ROOT_FLAG = "--root";
const ROOT_FLAG_WITH_VALUE = "--root=";
const COLOR_FLAG = "--color";
const COLOR_FLAG_WITH_VALUE = "--color=";

/** The global options as a line is read; each one found fills it in. */
interface GlobalDraft {
  isJson: boolean;
  isHelp: boolean;
  root: string | undefined;
  color: ColorChoice;
}

/** Where the reading of a line stands: what it has set, what is left to read and what it knows of the command. */
interface GlobalScan {
  readonly queue: string[];
  readonly rest: string[];
  readonly draft: GlobalDraft;
  /** The spec of a word that names a command whose operands end in free-form text; nothing for any other. */
  messageSpecOf(word: string): CommandSpec | undefined;
  failure: string | undefined;
  messageSpec: CommandSpec | undefined;
  isCommandRead: boolean;
  operandCount: number;
  isTextOpen: boolean;
}

/** The value of `<flag>=<value>`, and nothing for any other word. */
function inlineValueOf(word: string, flagWithValue: string): string | undefined {
  if (word.startsWith(flagWithValue)) {
    return word.slice(flagWithValue.length);
  }
  return undefined;
}

function isColorChoice(value: string): value is ColorChoice {
  const choices: readonly string[] = COLOR_CHOICES;
  return choices.includes(value);
}

/**
 * Reads `--color <when>` or `--color=<when>`, taking the value from `queue`. It fails when the value is
 * missing or is not one of the three choices, and then takes nothing from `queue`.
 */
function takeColor(word: string, queue: string[], draft: GlobalDraft): Result<boolean, string> {
  const inline = inlineValueOf(word, COLOR_FLAG_WITH_VALUE);
  const value = inline ?? queue[0];
  if (value === undefined || !isColorChoice(value)) {
    return err("--color needs auto, always or never");
  }
  if (inline === undefined) {
    queue.shift();
  }
  draft.color = value;
  return ok(true);
}

/**
 * Reads `word` as a global option, taking a `--root` folder or a `--color` choice from `queue`. It answers
 * false when `word` is not one, and fails when `--root` has no folder or `--color` no choice. A failure takes nothing from `queue`, so a `--json` that stood
 * where the folder should be is still read.
 */
function takeOneGlobal(word: string, queue: string[], draft: GlobalDraft): Result<boolean, string> {
  if (word === "--json") {
    draft.isJson = true;
    return ok(true);
  }
  if (word === "-h" || word === "--help") {
    draft.isHelp = true;
    return ok(true);
  }
  if (word === "--no-color") {
    draft.color = "never";
    return ok(true);
  }
  if (word === COLOR_FLAG || word.startsWith(COLOR_FLAG_WITH_VALUE)) {
    return takeColor(word, queue, draft);
  }
  if (word !== ROOT_FLAG && !word.startsWith(ROOT_FLAG_WITH_VALUE)) {
    return ok(false);
  }
  const inline = inlineValueOf(word, ROOT_FLAG_WITH_VALUE);
  const value = inline ?? queue[0];
  if (value === undefined || value === "" || (inline === undefined && isFlagToken(value))) {
    return err("--root needs a folder");
  }
  if (inline === undefined) {
    queue.shift();
  }
  draft.root = value;
  return ok(true);
}

/**
 * True when `word` is the first word of a message's text: a word that is not a `--` option, arriving after
 * every operand the command requires (the seat). From there the text is free-form, so `-h` is a word of it
 * like any other, and global options other than a final `--json` are no longer read.
 */
function startsMessageText(word: string, messageSpec: CommandSpec, operandCount: number): boolean {
  return operandCount >= messageSpec.operands.length && !isFlagToken(word);
}

/** Takes in a word that no global option claimed: the command's own name, a flag of it, or an operand. */
function readCommandWord(scan: GlobalScan, word: string): void {
  if (!scan.isCommandRead) {
    scan.isCommandRead = true;
    scan.messageSpec = scan.messageSpecOf(word);
    return;
  }
  if (scan.messageSpec?.valueFlags.includes(word)) {
    // The word after a value flag is its value, whatever it looks like; the tokenizer judges it.
    const value = scan.queue.shift();
    if (value !== undefined) {
      scan.rest.push(value);
    }
    return;
  }
  if (!isFlagToken(word)) {
    scan.operandCount += 1;
  }
}

function readWord(scan: GlobalScan, word: string): void {
  if (scan.isTextOpen) {
    scan.rest.push(word);
    return;
  }
  if (scan.messageSpec !== undefined && startsMessageText(word, scan.messageSpec, scan.operandCount)) {
    scan.isTextOpen = true;
    scan.rest.push(word);
    return;
  }
  const taken = takeOneGlobal(word, scan.queue, scan.draft);
  if (!taken.ok) {
    scan.failure ??= taken.error;
    return;
  }
  if (taken.value) {
    return;
  }
  scan.rest.push(word);
  readCommandWord(scan, word);
}

/** What reading the global options leaves of a command line. */
export interface GlobalTake {
  readonly isJson: boolean;
  readonly root: string | undefined;
  readonly isHelp: boolean;
  /** What `--color` or `--no-color` asked for; `auto` when neither was given. */
  readonly color: ColorChoice;
  readonly rest: readonly string[];
  /** The first global option that could not be read, if any. The options after it were still read. */
  readonly failure: string | undefined;
}

/**
 * Pulls global flags out of the words before any `--`; the rest is the command's. When these words run to the
 * end of argv, a final `--json` is reserved for machine output, even after free-form message text.
 * A global option that cannot be read is kept as the failure, while later flags can still set the output mode.
 */
export function takeGlobalOptions(
  words: readonly string[],
  messageSpecOf: (word: string) => CommandSpec | undefined,
  options?: { readonly isAtArgvEnd: boolean; readonly shouldStopAtCommand?: boolean },
): GlobalTake {
  const queue = [...words];
  const isJson = options?.isAtArgvEnd === true && queue.at(-1) === "--json";
  if (isJson) {
    queue.pop();
  }
  const scan: GlobalScan = {
    queue,
    rest: [],
    draft: { isJson, isHelp: false, root: undefined, color: "auto" },
    messageSpecOf,
    failure: undefined,
    messageSpec: undefined,
    isCommandRead: false,
    operandCount: 0,
    isTextOpen: false,
  };
  for (let word = scan.queue.shift(); word !== undefined; word = scan.queue.shift()) {
    readWord(scan, word);
    if (options?.shouldStopAtCommand === true && scan.isCommandRead) {
      // A command with its own parser owns the entire tail, even words that look like global options.
      scan.rest.push(...scan.queue);
      break;
    }
  }
  return {
    isJson: scan.draft.isJson,
    root: scan.draft.root,
    isHelp: scan.draft.isHelp,
    color: scan.draft.color,
    rest: scan.rest,
    failure: scan.failure,
  };
}
