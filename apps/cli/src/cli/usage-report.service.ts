import type { CliEnvironment } from "./cli-environment.types.ts";
import type { CommandName } from "./command-spec.policy.ts";
import { EXIT_CODE } from "./exit-codes.policy.ts";
import { suggestCommand, suggestFlag } from "./suggest.policy.ts";
import { shortUsageOf } from "./usage.policy.ts";

const UNKNOWN_COMMAND = "unknown command ";
const UNKNOWN_OPTION = /^unknown option (?<flag>--[^\s;]+)/u;

function suggestionOf(command: CommandName | undefined, reason: string): string | undefined {
  if (command === undefined && reason.startsWith(UNKNOWN_COMMAND)) {
    const word = reason.slice(UNKNOWN_COMMAND.length);
    if (word.startsWith("--")) {
      return suggestFlag(undefined, word);
    }
    return suggestCommand(word);
  }
  const flag = UNKNOWN_OPTION.exec(reason)?.groups?.flag;
  if (flag !== undefined) {
    return suggestFlag(command, flag);
  }
  return undefined;
}

/**
 * A bad invocation reported: why, and the command's usage, go to stderr, and under `--json` the refusal goes to
 * stdout too, so a script is never left with nothing. Every refused line comes here, whether the line itself was
 * wrong or the command found it cannot run where it was asked to.
 */
export function reportUsage(input: {
  readonly command: CommandName | undefined;
  readonly reason: string;
  readonly isJson: boolean;
  readonly environment: CliEnvironment;
}): number {
  const { command, reason, environment } = input;
  const suggestion = suggestionOf(command, reason);
  let refusal = `seatd: ${reason}`;
  if (!input.isJson && suggestion !== undefined) {
    refusal += `; did you mean '${suggestion}'?`;
  }
  environment.output.err(refusal);
  environment.output.err(shortUsageOf(command));
  if (input.isJson) {
    environment.output.out(
      JSON.stringify({
        ok: false,
        command: command ?? null,
        error: "USAGE",
        reason,
        suggestion: suggestion ?? null,
      }),
    );
  }
  return EXIT_CODE.usage;
}
