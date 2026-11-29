import { type CommandLine, type ParsedCommand, parseCommandLine } from "./command-line.policy.ts";

/** The working folder every line is parsed from. */
export const CWD = "/work/here";

export function parse(...argv: string[]): CommandLine {
  return parseCommandLine({ argv, cwd: CWD });
}

/** The command a line asks for, failing the test when the line was not a run. */
export function commandOf(...argv: string[]): ParsedCommand {
  const line = parse(...argv);
  if (line.kind !== "run") {
    throw new Error(`expected a run, got ${JSON.stringify(line)}`);
  }
  return line.command;
}

export function reasonOf(...argv: string[]): string {
  const line = parse(...argv);
  if (line.kind !== "usage") {
    throw new Error(`expected a usage failure, got ${JSON.stringify(line)}`);
  }
  return line.reason;
}

/** The reason of a usage failure, and an empty text for any other line. */
export function reasonText(line: CommandLine): string {
  if (line.kind === "usage") {
    return line.reason;
  }
  return "";
}
