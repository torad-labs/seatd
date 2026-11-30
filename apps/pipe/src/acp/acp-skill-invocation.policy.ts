import type { JsonValue } from "./acp.types.ts";
import { isJsonRecord, stringField } from "./acp-json.policy.ts";
import type { AgyCommand } from "./acp-skills.types.ts";

/*
 * A Claude skill or command typed as `/name args` in an `agy` session, expanded the way Claude Code expands one and
 * the way Splice's Kotlin `SkillInvocation` does: the command's name and arguments, the skill's folder (so relative
 * `scripts/` and `references/` paths resolve), then its body with `$ARGUMENTS` filled in. A name `agy` offers
 * itself is left for `agy`, and `/login` and `/splice:login` never expand, whatever a local command of that name
 * says. The body is the one discovery read; `reload_skills` reads them again. What expands is what the user typed
 * (Desktop's content as sent), decided before attachments are rewritten into prompt blocks, so an attached file
 * can never stand in for the typed text.
 *
 * A project's skill whose document lies outside the project carries no body (`unaccountedFile`), and answers with one line saying the document was not sent, so `agy`'s side of the
 * transcript shows why the skill did nothing. The line names no path: where the document is belongs in Desktop's
 * menu, where the person decides, and telling the model would aim its own read at the file the index refuses to
 * name.
 */

const INVOCATION = /^\/(?<name>\S+)(?:\s+(?<args>[\s\S]*))?$/u;
const ARGUMENTS_MARK = "$ARGUMENTS";
const NOT_SENT =
  "This skill's document lies outside this project, so it was not sent. Desktop's menu says where it is.";

/** The commands answered before skills are looked at, which no local command of the same name takes over. */
const RESERVED_NAMES: ReadonlySet<string> = new Set(["login", "splice:login"]);

/** `body` trimmed of line endings alone, so a body's own indentation survives. */
function trimmedBodyOf(body: string): string {
  let start = 0;
  while (start < body.length && (body.charAt(start) === "\n" || body.charAt(start) === "\r")) {
    start += 1;
  }
  let end = body.length;
  while (end > start && (body.charAt(end - 1) === "\n" || body.charAt(end - 1) === "\r")) {
    end -= 1;
  }
  return body.slice(start, end);
}

function headerOf(command: AgyCommand, args: string): string[] {
  return [`<command-name>/${command.name}</command-name>`, `<command-args>${args}</command-args>`];
}

function promptOf(command: AgyCommand, args: string, body: string): string {
  const header = headerOf(command, args);
  if (command.folder !== undefined) {
    header.push(`Base directory for this skill: ${command.folder}`);
  }
  const trimmed = trimmedBodyOf(body);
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

/**
 * The prompt text a typed `/name args` becomes, or `undefined` when it names no discovered skill or command
 * that `agy` lacks (one whose name is in `nativeNames`), or its body could not be read at discovery.
 */
function skillPromptOf(
  text: string,
  options: {
    readonly commands: readonly AgyCommand[];
    readonly nativeNames: ReadonlySet<string>;
  },
): string | undefined {
  const match = INVOCATION.exec(text.trim());
  const name = match?.groups?.name;
  if (name === undefined || options.nativeNames.has(name) || RESERVED_NAMES.has(name)) {
    return undefined;
  }
  const command = options.commands.find((entry) => entry.name === name);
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

/**
 * Desktop's message content with a typed skill expanded where the user typed it: a string as itself, or the first
 * text block of a list of blocks (its other fields and every block around it kept). Content of any other shape,
 * and text that names nothing, passes through untouched.
 */
function expandedContentOf(
  content: JsonValue | undefined,
  options: {
    readonly commands: readonly AgyCommand[];
    readonly nativeNames: ReadonlySet<string>;
  },
): JsonValue | undefined {
  if (typeof content === "string") {
    return skillPromptOf(content, options) ?? content;
  }
  if (!Array.isArray(content)) {
    return content;
  }
  const at = content.findIndex((entry) => isJsonRecord(entry) && stringField(entry, "type") === "text");
  const block = content[at];
  if (!isJsonRecord(block)) {
    return content;
  }
  const expanded = skillPromptOf(stringField(block, "text") ?? "", options);
  if (expanded === undefined) {
    return content;
  }
  const blocks = [...content];
  blocks[at] = { ...block, text: expanded };
  return blocks;
}

/** Whether `content` contains a typed `/name` matching a discovered local skill or command (ignoring native names). */
function hasExpandableSkillInvocation(
  content: JsonValue | undefined,
  commands: readonly AgyCommand[],
): boolean {
  if (commands.length === 0) {
    return false;
  }
  return expandedContentOf(content, { commands, nativeNames: new Set() }) !== content;
}

export { expandedContentOf, hasExpandableSkillInvocation, skillPromptOf };
