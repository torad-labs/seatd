import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { type CommandSpec, isFlagToken } from "./command-spec.policy.ts";

/** The words of a command as they are sorted, and the words still to come. */
interface TokenScan {
  readonly queue: string[];
  readonly spec: CommandSpec;
  readonly operands: string[];
  readonly values: Map<string, string>;
  readonly repeatedValues: Map<string, string[]>;
  readonly switches: Set<string>;
}

/** A flag word: its name, and the value after an `=` when it was written `--name=value`. */
interface FlagWord {
  readonly name: string;
  readonly inline: string | undefined;
}

/**
 * True once a command whose operands end in free-form text (`sendMessage`) has its required operands and a
 * word of that text. From there a word that is one of the command's own options would not be an option the
 * caller meant, so it is refused.
 */
function isTextBegun(operandCount: number, commandSpec: CommandSpec): boolean {
  return commandSpec.isVariadic && operandCount > commandSpec.operands.length;
}

function splitFlag(word: string): FlagWord {
  const equals = word.indexOf("=");
  if (equals === -1) {
    return { name: word, inline: undefined };
  }
  return { name: word.slice(0, equals), inline: word.slice(equals + 1) };
}

/** Takes a value flag and its value, from the word itself or the next one. Answers why not, when it cannot. */
function readValueFlag(scan: TokenScan, flag: FlagWord): string | undefined {
  const value = flag.inline ?? scan.queue.shift();
  if (value === undefined || value === "" || (flag.inline === undefined && isFlagToken(value))) {
    return `${flag.name} needs a value`;
  }
  if (scan.spec.repeatableValueFlags.includes(flag.name)) {
    const values = scan.repeatedValues.get(flag.name) ?? [];
    values.push(value);
    scan.repeatedValues.set(flag.name, values);
    return undefined;
  }
  if (scan.values.has(flag.name)) {
    return `${flag.name} was given twice`;
  }
  scan.values.set(flag.name, value);
  return undefined;
}

/** Takes a switch. Answers why not, when it cannot. */
function readSwitchFlag(scan: TokenScan, flag: FlagWord): string | undefined {
  if (flag.inline !== undefined) {
    return `${flag.name} takes no value`;
  }
  if (scan.switches.has(flag.name)) {
    return `${flag.name} was given twice`;
  }
  scan.switches.add(flag.name);
  return undefined;
}

/** Why a `--` word that is none of the command's own options is refused. */
function unknownOptionReason(commandSpec: CommandSpec, name: string): string {
  if (commandSpec.tail === "words") {
    return `unknown option ${name}; message text that looks like an option goes after --`;
  }
  return `unknown option ${name}`;
}

/** Takes in one `--` word. Answers why not, when it cannot. */
function readFlag(scan: TokenScan, flag: FlagWord): string | undefined {
  const isValueFlag = scan.spec.valueFlags.includes(flag.name);
  const isSwitchFlag = scan.spec.switchFlags.includes(flag.name);
  if ((isValueFlag || isSwitchFlag) && isTextBegun(scan.operands.length, scan.spec)) {
    return `${flag.name} follows the message text; put options before the text, or quote the text if ${flag.name} is part of it`;
  }
  if (isValueFlag) {
    return readValueFlag(scan, flag);
  }
  if (isSwitchFlag) {
    return readSwitchFlag(scan, flag);
  }
  return unknownOptionReason(scan.spec, flag.name);
}

/** Takes in one word, an operand or a flag. Answers why not, when it cannot. */
function readToken(scan: TokenScan, word: string): string | undefined {
  if (!isFlagToken(word)) {
    scan.operands.push(word);
    return undefined;
  }
  return readFlag(scan, splitFlag(word));
}

/** Why the operands read are too few or too many for the command, when they are. */
function operandCountRefusal(operands: readonly string[], commandSpec: CommandSpec): string | undefined {
  const required = commandSpec.operands.length;
  const missing = commandSpec.operands[operands.length];
  if (operands.length < required && missing !== undefined) {
    return `missing <${missing}>`;
  }
  const extra = operands[required];
  const isOpenEnded = commandSpec.isVariadic || commandSpec.isOperandList;
  if (operands.length > required && !isOpenEnded && extra !== undefined) {
    return `unexpected argument ${extra}`;
  }
  return undefined;
}

/** One command's words, sorted into operands, flags that take a value, switches, and what follows `--`. */
export interface CommandTokens {
  readonly operands: readonly string[];
  readonly values: ReadonlyMap<string, string>;
  readonly repeatedValues: ReadonlyMap<string, readonly string[]>;
  readonly switches: ReadonlySet<string>;
  readonly tail: readonly string[] | undefined;
}

/** The operand at `index`, or an empty word when the line has fewer operands. */
export function operandAt(tokens: CommandTokens, index: number): string {
  return tokens.operands[index] ?? "";
}

/** Words before the first bare `--`, and the words after it. */
export function splitAtTerminator(argv: readonly string[]): {
  readonly head: readonly string[];
  readonly tail: readonly string[] | undefined;
} {
  const index = argv.indexOf("--");
  if (index === -1) {
    return { head: argv, tail: undefined };
  }
  return { head: argv.slice(0, index), tail: argv.slice(index + 1) };
}

/**
 * Sorts a command's words by what its spec says it takes. Anything the spec does not allow is a failure that
 * says why: an option twice, an option with no value, an option after the message text, an operand too few or
 * too many, or a `--` the command does not take.
 */
export function tokenize(input: {
  readonly words: readonly string[];
  readonly spec: CommandSpec;
  readonly tail: readonly string[] | undefined;
}): Result<CommandTokens, string> {
  if (input.tail !== undefined && input.spec.tail === "none") {
    return err("unexpected -- ; this command takes no extra arguments");
  }
  const scan: TokenScan = {
    queue: [...input.words],
    spec: input.spec,
    operands: [],
    values: new Map<string, string>(),
    repeatedValues: new Map<string, string[]>(),
    switches: new Set<string>(),
  };
  for (let word = scan.queue.shift(); word !== undefined; word = scan.queue.shift()) {
    const refusal = readToken(scan, word);
    if (refusal !== undefined) {
      return err(refusal);
    }
  }
  const countRefusal = operandCountRefusal(scan.operands, input.spec);
  if (countRefusal !== undefined) {
    return err(countRefusal);
  }
  return ok({
    operands: scan.operands,
    values: scan.values,
    repeatedValues: scan.repeatedValues,
    switches: scan.switches,
    tail: input.tail,
  });
}
