import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { resolveCommandName } from "./command-alias.policy.ts";
import { COMMAND_SPECS, type CommandName, isCommandName, isFlagToken } from "./command-spec.policy.ts";
import { tokenize } from "./command-tokens.policy.ts";

/*
 * What a `seatd help ...` or `seatd <command> --help` line asks for. help takes at most one topic, a
 * command's name in either spelling or `options`, and no options of its own beyond the global ones, so
 * a word after the topic is refused as an ordinary command refuses it, never ignored. Beside --help a
 * command's own words may be a line still being written, so a missing operand or a value not yet typed
 * is let be, while a word the command would never take is refused.
 */

/** The refusals of a command's own words that `--help` beside them does not excuse. */
const NEVER_TAKEN = ["unknown option ", "unexpected argument ", "unexpected -- "] as const;

/** What `seatd help` is asked for: nothing (the summary), the global options page, or one command. */
type HelpPage = CommandName | "options" | undefined;

/**
 * Why a word after help's topic is refused. A `--` word reads as an unknown option, so the usage report
 * can suggest the global option it was likely meant to be.
 */
function extraHelpWordReason(word: string): string {
  if (isFlagToken(word)) {
    return `unknown option ${word}; help takes only a topic`;
  }
  return `unexpected argument ${word}; help takes one topic`;
}

/** In a `help <family> ...` line, the first word after the family's name, which help never takes. */
function helpExtraWordOf(rest: readonly string[]): string | undefined {
  if (rest[0] !== "help") {
    return undefined;
  }
  return rest[2];
}

/** The page the words after `help` name, or why they name none. */
function helpPageOf(words: readonly string[]): Result<HelpPage, string> {
  const [topic, extra] = words;
  if (extra !== undefined) {
    return err(extraHelpWordReason(extra));
  }
  if (topic === undefined) {
    return ok(undefined);
  }
  if (topic === "options") {
    return ok("options");
  }
  const command = resolveCommandName(topic);
  if (isCommandName(command)) {
    return ok(command);
  }
  return err(`unknown command ${topic}`);
}

/** Why the command's words beside --help are refused, or undefined when the command could take them. */
function commandHelpRefusal(input: {
  readonly name: CommandName;
  readonly words: readonly string[];
  readonly tail: readonly string[] | undefined;
}): string | undefined {
  const tokens = tokenize({ words: input.words, spec: COMMAND_SPECS[input.name], tail: input.tail });
  if (tokens.ok) {
    return undefined;
  }
  const reason = tokens.error;
  if (NEVER_TAKEN.some((prefix) => reason.startsWith(prefix))) {
    return reason;
  }
  return undefined;
}

export type { HelpPage };
export { commandHelpRefusal, extraHelpWordReason, helpExtraWordOf, helpPageOf };
