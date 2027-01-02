import type { AgyCommand } from "./acp-skills.types.ts";

/*
 * A Claude skill or command typed as `/name args` in an `agy` session, expanded the way Claude Code expands one: the
 * command's name and arguments, the skill's folder (so relative `scripts/` and `references/` paths resolve), then its
 * body with `$ARGUMENTS` filled in. `/login` and `/splice:login` never expand, whatever a local command of that name
 * says. The body is read when the line is sent (`claude-typed-skill.adapter.ts`). What expands is what the person
 * typed, before the files sent with it are named, so an attached file can never stand in for the typed text.
 *
 * A project's skill whose document lies outside the project carries no body (`unaccountedFile`), and answers with one
 * line saying the document was not sent, so `agy`'s side of the transcript shows why the skill did nothing. The line
 * names no path: telling the model would aim its own read at the file the index refuses to name.
 */

const INVOCATION = /^\/(?<name>\S+)(?:\s+(?<args>[\s\S]*))?$/u;
/**
 * The line endings around a body, and nothing else, so its own indentation survives. The lookbehind keeps a long run of
 * them inside a body from costing quadratic time.
 */
const OUTER_LINE_ENDS = /^[\r\n]+|(?<![\r\n])[\r\n]+$/gu;
const ARGUMENTS_MARK = "$ARGUMENTS";
const NOT_SENT = "This skill's document lies outside this project, so it was not sent.";

/** The commands answered before skills are looked at, which no local command of the same name takes over. */
const RESERVED_NAMES: ReadonlySet<string> = new Set(["login", "splice:login"]);

function headerOf(command: AgyCommand, args: string): string[] {
  return [`<command-name>/${command.name}</command-name>`, `<command-args>${args}</command-args>`];
}

function promptOf(command: AgyCommand, args: string, body: string): string {
  const header = headerOf(command, args);
  if (command.folder !== undefined) {
    header.push(`Base directory for this skill: ${command.folder}`);
  }
  const trimmed = body.replace(OUTER_LINE_ENDS, "");
  let filled = trimmed;
  if (trimmed.includes(ARGUMENTS_MARK)) {
    // The arguments are filled in as typed: `$$` and `$&` in them are text, not replacement patterns.
    filled = trimmed.replaceAll(ARGUMENTS_MARK, () => args);
  } else if (args.length > 0 && trimmed.length === 0) {
    filled = `ARGUMENTS: ${args}`;
  } else if (args.length > 0) {
    filled = `${trimmed}\n\nARGUMENTS: ${args}`;
  }
  return `${header.join("\n")}\n\n${filled}`.trimEnd();
}

/** The name a typed `/name args` asks for, or `undefined` when the text is no such line or names a reserved command. */
function typedNameOf(text: string): string | undefined {
  const name = INVOCATION.exec(text.trim())?.groups?.name;
  if (name === undefined || RESERVED_NAMES.has(name)) {
    return undefined;
  }
  return name;
}
/**
 * The prompt text a typed `/name args` becomes, or `undefined` when it names no discovered skill or command, or its
 * body could not be read at discovery.
 */
function skillPromptOf(text: string, commands: readonly AgyCommand[]): string | undefined {
  const match = INVOCATION.exec(text.trim());
  const name = match?.groups?.name;
  if (name === undefined || RESERVED_NAMES.has(name)) {
    return undefined;
  }
  const command = commands.find((entry) => entry.name === name);
  if (command === undefined) {
    return undefined;
  }
  const args = (match?.groups?.args ?? "").trim();
  if (command.unaccountedFile !== undefined) {
    return `${headerOf(command, args).join("\n")}\n\n${NOT_SENT}`;
  }
  if (command.body === undefined) {
    return undefined;
  }
  return promptOf(command, args, command.body);
}

export { skillPromptOf, typedNameOf };
