import type { SkillDocument } from "./acp-skill-markdown.policy.ts";
import type { AgyCommand, LocalSkillItem } from "./acp-skills.types.ts";

/*
 * What a Claude skill or command file says about itself, read the way Splice's Kotlin `SkillFrontmatter` reads
 * it: YAML scalars by hand (plain, single- and double-quoted, block markers, a value begun on the line below an
 * empty key), `#` a comment only at a word's start or after a space or tab, folded to one line for the menu; the
 * description frontmatter did not give falls back to the body's first line. Discovery keeps the first winner of
 * each name, file and folder, and Desktop's menu puts `agy`'s commands before the local ones, each name once.
 */

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const BLOCK_MARKERS: ReadonlySet<string> = new Set([">", ">-", ">+", "|", "|-", "|+"]);
const HEADING_PREFIX = /^#{1,6}(?:\s+|$)/u;
const WHITESPACE_FIRST = /^\s/u;
const LINE_BREAK = /\r\n|\r|\n/u;
// Autocomplete needs a short summary even when the first body line is very long.
const FALLBACK_DESCRIPTION_MAX_CODE_POINTS = 250;
const ELLIPSIS = "…";

/** A name a skill or command may be typed by, or `undefined` when the text is no such name. */
function validSkillNameOf(text: string): string | undefined {
  if (NAME_PATTERN.test(text)) {
    return text;
  }
  return undefined;
}

function isCommentSpace(char: string): boolean {
  return char === " " || char === "\t";
}

/**
 * `line` without its YAML comment: a `#` at its start or after a space or tab begins one, while a `#` inside a
 * word (`C#`, `a#b`) or after another space character (a no-break space) is text. Trimmed.
 */
function uncommented(line: string): string {
  let cut = -1;
  for (let at = 0; at < line.length; at += 1) {
    if (line.startsWith("#", at) && (at === 0 || isCommentSpace(line.charAt(at - 1)))) {
      cut = at;
      break;
    }
  }
  if (cut === -1) {
    return line.trim();
  }
  return line.slice(0, cut).trim();
}

interface ContinuationLine {
  readonly index: number;
  readonly line: string;
}

/**
 * The lines after `at` that continue its value: indented or blank ones. A comment line, one whose text starts
 * with `#` at any indent, belongs to YAML and is dropped before the run is measured, so it neither starts a value
 * nor ends one; inside a block or quoted scalar (`isContent`) it is text and stays.
 */
function continuationLines(
  front: readonly string[],
  at: number,
  options: { readonly isContent: boolean },
): readonly ContinuationLine[] {
  const lines: ContinuationLine[] = [];
  for (let index = at + 1; index < front.length; index += 1) {
    const line = front[index] ?? "";
    if (options.isContent || !line.trimStart().startsWith("#")) {
      if (line.trim().length > 0 && !WHITESPACE_FIRST.test(line)) {
        break;
      }
      lines.push({ index, line });
    }
  }
  return lines;
}

/**
 * The line the value of the key at `keyAt` starts on: that line, or for an empty `key:` (a comment aside) the
 * first non-blank indented line below it that is no comment line, when there is one.
 */
function valueStartAt(front: readonly string[], keyAt: number): number {
  const line = front[keyAt] ?? "";
  if (uncommented(line.slice(line.indexOf(":") + 1)).length > 0) {
    return keyAt;
  }
  const first = continuationLines(front, keyAt, { isContent: false }).find(
    (continuation) => continuation.line.trim().length > 0,
  );
  return first?.index ?? keyAt;
}

function escapedCharOf(quote: string, current: string, next: string): string | undefined {
  if (quote === "'") {
    if (current === quote && next === quote) {
      return next;
    }
    return undefined;
  }
  if (current === "\\" && (next === quote || next === "\\")) {
    return next;
  }
  return undefined;
}

/** The text inside `text`'s quotes, escapes read; `undefined` when no unescaped closing quote appears. */
function unquotedScalar(text: string, quote: string): string | undefined {
  let value = "";
  let at = 1;
  while (at < text.length) {
    const current = text.charAt(at);
    at += 1;
    const escaped = escapedCharOf(quote, current, text.charAt(at));
    if (escaped !== undefined) {
      value += escaped;
      at += 1;
    } else if (current === quote) {
      return value;
    } else {
      value += current;
    }
  }
  return undefined;
}

function foldedScalar(inline: string, front: readonly string[], at: number): string {
  const lines = [inline, ...continuationLines(front, at, { isContent: true }).map(({ line }) => line)];
  return lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(" ");
}

/** A plain scalar's lines folded with spaces, each cut at its comment; a line that carried one ends it. */
function plainScalar(lines: readonly string[]): string {
  const parts: string[] = [];
  for (const line of lines) {
    const text = uncommented(line);
    if (text.length > 0) {
      parts.push(text);
    }
    if (text !== line.trim() && parts.length > 0) {
      break;
    }
  }
  return parts.join(" ");
}

/**
 * A frontmatter `key`'s value. A quoted scalar keeps a `#` inside its quotes and drops what follows the closing
 * quote; a plain one ends at a YAML comment; a block scalar (`>` or `|`, a comment allowed after the marker)
 * keeps its lines whole. An empty `key:` takes its value from the first indented line below it, read the same
 * way.
 */
function scalarOf(front: readonly string[], key: string): string {
  const keyAt = front.findIndex((line) => line.startsWith(`${key}:`));
  if (keyAt === -1) {
    return "";
  }
  const startAt = valueStartAt(front, keyAt);
  let inline: string;
  if (startAt === keyAt) {
    const line = front[keyAt] ?? "";
    inline = line.slice(line.indexOf(":") + 1).trim();
  } else {
    inline = (front[startAt] ?? "").trim();
  }
  const opening = inline.charAt(0);
  if (opening === "'" || opening === '"') {
    const folded = foldedScalar(inline, front, startAt);
    return unquotedScalar(folded, opening) ?? folded;
  }
  if (BLOCK_MARKERS.has(uncommented(inline))) {
    return foldedScalar("", front, startAt);
  }
  return plainScalar([
    inline,
    ...continuationLines(front, startAt, { isContent: false }).map(({ line }) => line),
  ]);
}

function bodyDescriptionOf(body: string): string {
  const line =
    body
      .split(LINE_BREAK)
      .map((candidate) => candidate.trim().replace(HEADING_PREFIX, ""))
      .find((candidate) => candidate.trim().length > 0) ?? "";
  const codePoints = [...line];
  if (codePoints.length <= FALLBACK_DESCRIPTION_MAX_CODE_POINTS) {
    return line;
  }
  const cut = codePoints
    .slice(0, FALLBACK_DESCRIPTION_MAX_CODE_POINTS - 1)
    .join("")
    .trimEnd();
  return `${cut}${ELLIPSIS}`;
}

/** The discovered skill or command one file's document (and the body read with it) describes. */
function skillItemOf(options: {
  readonly metadata: SkillDocument;
  readonly body: string | undefined;
  readonly file: string;
  readonly folder: string | undefined;
  readonly root: string;
  readonly indexPath: string | undefined;
  readonly unaccountedFile: string | undefined;
  readonly fallbackName: string;
}): LocalSkillItem {
  const front = options.metadata.frontmatter;
  const description = scalarOf(front, "description");
  let fallbackDescription = "";
  if (description.trim().length === 0) {
    fallbackDescription = bodyDescriptionOf(options.metadata.body);
  }
  return {
    name: validSkillNameOf(scalarOf(front, "name")) ?? options.fallbackName,
    description,
    fallbackDescription,
    hint: scalarOf(front, "argument-hint"),
    body: options.body,
    file: options.file,
    folder: options.folder,
    root: options.root,
    indexPath: options.indexPath,
    unaccountedFile: options.unaccountedFile,
    isUserInvocable: scalarOf(front, "user-invocable").toLowerCase() !== "false",
    isModelInvocable: scalarOf(front, "disable-model-invocation").toLowerCase() !== "true",
  };
}

/**
 * What Desktop's menu shows for a skill, and only Desktop's: `agy`'s index takes the frontmatter description
 * alone. A skill whose document lies outside its project says where that document is, since the person cannot see
 * it anywhere else and is the one deciding whether to send it; the summary its own body would give is left out
 * there, being a line of a file nobody can vouch for.
 */
function menuDescriptionOf(skill: LocalSkillItem): string {
  const described = skill.description.trim().length > 0;
  if (skill.unaccountedFile === undefined) {
    if (described) {
      return skill.description;
    }
    return skill.fallbackDescription;
  }
  const where = `Outside this project: ${skill.unaccountedFile}`;
  if (described) {
    return `${where} — ${skill.description}`;
  }
  return where;
}

/**
 * The Desktop command entry a discovered skill or command offers, at the description the menu shows. A skill or
 * command whose document or folder lies outside its project carries that path and neither body nor folder, so
 * typing it answers that the document was not sent and neither reaches a prompt.
 */
function commandOfLocalSkill(skill: LocalSkillItem): AgyCommand {
  if (skill.unaccountedFile !== undefined) {
    return {
      name: skill.name,
      description: menuDescriptionOf(skill),
      hint: skill.hint,
      unaccountedFile: skill.unaccountedFile,
    };
  }
  return {
    name: skill.name,
    description: menuDescriptionOf(skill),
    hint: skill.hint,
    body: skill.body,
    folder: skill.folder,
  };
}

/**
 * The first of each name, real file and real folder; a repeat of any of the three drops the latecomer. Accounted
 * entries are kept before unaccounted outside-project links so a project's refused link can never claim a name,
 * file or folder over a valid skill or command of the person's own.
 */
function winningSkillsOf(entries: readonly LocalSkillItem[]): LocalSkillItem[] {
  const ordered = [
    ...entries.filter((entry) => entry.unaccountedFile === undefined),
    ...entries.filter((entry) => entry.unaccountedFile !== undefined),
  ];
  const names = new Set<string>();
  const files = new Set<string>();
  const folders = new Set<string>();
  return ordered.filter((entry) => {
    let isFreshPath = !files.has(entry.file);
    if (entry.folder !== undefined && folders.has(entry.folder)) {
      isFreshPath = false;
    }
    const isFresh = !names.has(entry.name) && isFreshPath;
    if (isFresh) {
      names.add(entry.name);
      files.add(entry.file);
      if (entry.folder !== undefined) {
        folders.add(entry.folder);
      }
    }
    return isFresh;
  });
}

function uniqueByName(entries: readonly AgyCommand[]): AgyCommand[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    if (seen.has(entry.name)) {
      return false;
    }
    seen.add(entry.name);
    return true;
  });
}

/** The agent's own commands first, then discovered skills and commands whose names it does not already use. */
function mergeSlashCommands(agent: readonly AgyCommand[], discovered: readonly AgyCommand[]): AgyCommand[] {
  return uniqueByName([...agent, ...discovered]);
}

export {
  commandOfLocalSkill,
  menuDescriptionOf,
  mergeSlashCommands,
  skillItemOf,
  validSkillNameOf,
  winningSkillsOf,
};
