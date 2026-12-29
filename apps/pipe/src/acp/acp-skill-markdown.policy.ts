import { fileNameOf } from "./acp-skill-roots.policy.ts";

/*
 * A skill or command file split into frontmatter and body, read the way Splice's Kotlin `SkillMarkdown` reads
 * one: the bytes bounded at 1 MiB, a UTF-8 prefix decoded so a character the bound cut in two is dropped whole,
 * and YAML frontmatter split off when a closing delimiter (`---` or `...`, never indented) appears inside its first
 * 200 lines. The read always yields a document: frontmatter that never closed simply reads as the body, so a
 * large or odd file is never lost for its header alone. The body keeps the file's own line endings.
 */

// Claude Code's plugin skill limit, bounding the memory spent on a body given at invocation (1 MiB).
const SKILL_BODY_MAX_BYTES = 1_048_576;
// A missing closing delimiter must not turn a long body into metadata.
const MAX_FRONTMATTER_LINES = 200;
const DELIMITER = "---";
const LINE_END = /\r\n|\r|\n/gu;

interface SkillDocument {
  readonly frontmatter: readonly string[];
  readonly body: string;
  readonly isTruncated: boolean;
}

/** Decodes `bytes` as UTF-8 without replacing a trailing character the byte bound cut in two. */
function skillTextOfBytes(bytes: Uint8Array): string {
  const text = new TextDecoder("utf-8").decode(bytes, { stream: true });
  if (text.startsWith("\uFEFF")) {
    return text.slice(1);
  }
  return text;
}

function wholeDocument(text: string, isTruncated: boolean): SkillDocument {
  return { frontmatter: [], body: text, isTruncated };
}

function isOpeningDelimiter(lines: readonly string[]): boolean {
  return lines[0]?.trim() === DELIMITER;
}

function isClosingDelimiter(line: string): boolean {
  const endTrimmed = line.trimEnd();
  return endTrimmed === DELIMITER || endTrimmed === "...";
}

/** Where the body starts: just past the `delimiterAt`-th line ending, when that whole ending was read. */
function bodyStartOf(text: string, delimiterAt: number): number | undefined {
  let seen = 0;
  let at = 0;
  while (at < text.length) {
    const current = text.charAt(at);
    if (current !== "\r" && current !== "\n") {
      at += 1;
    } else {
      let past = at + 1;
      if (current === "\r" && text.charAt(past) === "\n") {
        past += 1;
      }
      if (seen === delimiterAt) {
        return past;
      }
      seen += 1;
      at = past;
    }
  }
  return undefined;
}

/**
 * Splits `text` into its frontmatter lines and the body below them. Text whose frontmatter never closes within
 * the line cap reads as the body, and a closing delimiter with nothing read below it leaves an empty body.
 */
function skillDocumentOf(text: string, isTruncated: boolean): SkillDocument {
  const head = text.split(LINE_END).slice(0, MAX_FRONTMATTER_LINES);
  if (!isOpeningDelimiter(head)) {
    return wholeDocument(text, isTruncated);
  }
  const delimiterAt = head.findIndex((line, index) => index > 0 && isClosingDelimiter(line));
  if (delimiterAt === -1) {
    return wholeDocument(text, isTruncated);
  }
  const frontmatter = head.slice(1, delimiterAt);
  const bodyStart = bodyStartOf(text, delimiterAt);
  if (bodyStart === undefined) {
    return { frontmatter, body: "", isTruncated };
  }
  return { frontmatter, body: text.slice(bodyStart), isTruncated };
}

/** The body a skill is given as; a truncated read says so and points at the file for the rest. */
function skillBodyOf(document: SkillDocument, file: string): string {
  if (!document.isTruncated) {
    return document.body;
  }
  return `${document.body}\n\n[truncated: this is only the start of ${fileNameOf(file)}; read the full file at ${file}]`;
}

export type { SkillDocument };
export { SKILL_BODY_MAX_BYTES, skillBodyOf, skillDocumentOf, skillTextOfBytes };
