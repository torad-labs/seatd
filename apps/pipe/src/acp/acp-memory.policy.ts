import type { MemoryFileText, MemoryFileType } from "./acp-context.types.ts";

/*
 * Claude's memory files as `seatd-pipe --acp` hands them to `agy`, by Claude Code's own rules: the `@path` imports
 * a memory file makes (outside code, relative to the importing file, or to the home folder with `~/`), and the
 * section appended to `agy`'s system prompt, each file under its path as Claude Code shows it to Claude.
 */

/** A fence's opening or closing line: up to three spaces, then three or more backticks or tildes. */
const FENCE = /^ {0,3}(?<marks>`{3,}|~{3,})(?<rest>.*)$/u;
const CODE_SPAN = /(?<ticks>`+)[\s\S]*?\k<ticks>/gu;
const HTML_COMMENT = /<!--[\s\S]*?-->/gu;
/** Claude Code 2.1.331's import grammar: `@` after a line's start or a space, then a path where `\ ` is a space. */
const IMPORT = /(?:^|\s)@(?<reference>(?:[^\s\\]|\\ )+)/gu;
const ESCAPED_SPACE = /\\ /gu;
const PUNCTUATION_ONLY = /^[#%^&*()]+/u;
const BARE_START = /^[a-zA-Z0-9._-]/u;
const HOME_PREFIX = "~/";
/** The extensions Claude Code reads an import of; one with any other extension is not text and is skipped. */
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set(
  (
    ".md .txt .text .json .yaml .yml .toml .xml .csv .html .htm .css .scss .sass .less .js .ts .tsx .jsx .mjs .cjs " +
    ".mts .cts .py .pyi .pyw .rb .erb .rake .go .rs .java .kt .kts .scala .c .cpp .cc .cxx .h .hpp .hxx .cs .swift " +
    ".sh .bash .zsh .fish .ps1 .bat .cmd .env .ini .cfg .conf .config .properties .sql .graphql .gql .proto .vue " +
    ".svelte .astro .ejs .hbs .pug .jade .php .pl .pm .lua .r .dart .ex .exs .erl .hrl .clj .cljs .cljc .edn .hs " +
    ".lhs .elm .ml .mli .f .f90 .f95 .for .cmake .make .makefile .gradle .sbt .rst .adoc .asciidoc .org .tex " +
    ".latex .lock .log .diff .patch"
  ).split(" "),
);

/** How Claude Code names where a memory file comes from when it shows the file to Claude. */
const DESCRIPTIONS: ReadonlyMap<MemoryFileType, string> = new Map([
  ["User", "user's private global instructions for all projects"],
  ["Project", "project instructions, checked into the codebase"],
  ["Local", "user's private project instructions, not checked in"],
]);

const PREAMBLE =
  "Codebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.";
const MEMORY_SECTION_START = `## Claude Memory Files\n\n${PREAMBLE}`;
const MEMORY_ENCODER = new TextEncoder();
const MEMORY_SECTION_START_BYTES: number = MEMORY_ENCODER.encode(MEMORY_SECTION_START).byteLength;
const MAX_MEMORY_BYTES = 524_288;

interface MemorySection {
  readonly files: readonly MemoryFileText[];
  readonly hasReachedLimit: boolean;
  append(file: MemoryFileText): boolean;
}

/** The reference an import names, as Claude Code reads it, or `undefined` when Claude Code would take none. */
function referenceOf(raw: string): string | undefined {
  const reference = raw.split("#")[0]?.replace(ESCAPED_SPACE, " ") ?? "";
  if (reference.length === 0 || reference === "/") {
    return undefined;
  }
  if (reference.startsWith("./") || reference.startsWith(HOME_PREFIX) || reference.startsWith("/")) {
    return reference;
  }
  if (reference.startsWith("@") || PUNCTUATION_ONLY.test(reference) || !BARE_START.test(reference)) {
    return undefined;
  }
  return reference;
}

/** Each line of `text` outside a fenced code block; a fence closes only on its own mark, at least as long, alone. */
function linesOutsideFences(text: string): readonly string[] {
  const outside: string[] = [];
  let open: string | undefined;
  for (const line of text.split("\n")) {
    const fence = FENCE.exec(line)?.groups;
    if (open === undefined && fence !== undefined) {
      open = fence.marks ?? "";
    } else if (open === undefined) {
      outside.push(line);
    } else {
      const marks = fence?.marks ?? "";
      if (marks.startsWith(open.slice(0, 1).repeat(open.length)) && (fence?.rest ?? "").trim().length === 0) {
        open = undefined;
      }
    }
  }
  return outside;
}

/**
 * The `@path` references a memory file makes, in order, as Claude Code 2.1.331 reads them: none inside a fenced code
 * block, a code span or an HTML comment, a `#` fragment cut off, and a bare `@README` or `@docs/x.md` taken as a path
 * relative to the importing file. Claude Code reads Markdown with a full parser; an indented code block is the one
 * kind of code this line reading does not see.
 */
function memoryImportsOf(text: string): readonly string[] {
  const references: string[] = [];
  for (const line of linesOutsideFences(text.replace(HTML_COMMENT, " "))) {
    for (const match of line.replace(CODE_SPAN, " ").matchAll(IMPORT)) {
      const reference = referenceOf(match.groups?.reference ?? "");
      if (reference !== undefined) {
        references.push(reference);
      }
    }
  }
  return references;
}

/** Whether Claude Code reads a file of this name as text: no extension, or one of `TEXT_EXTENSIONS`. */
function isTextFileName(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) {
    return true;
  }
  return TEXT_EXTENSIONS.has(name.slice(dot).toLowerCase());
}

function absolutePathOf(parts: readonly string[]): string {
  const resolved: string[] = [];
  for (const part of parts) {
    if (part === "..") {
      resolved.pop();
    } else if (part !== "." && part.length > 0) {
      resolved.push(part);
    }
  }
  return `/${resolved.join("/")}`;
}

function logicalPathOf(path: string): string {
  return absolutePathOf(path.split("/"));
}

/** Whether the absolute path is the folder or inside it after resolving lexical `.` and `..` components. */
function isInsideFolder(path: string, folder: string): boolean {
  if (!(path.startsWith("/") && folder.startsWith("/"))) {
    return false;
  }
  const base = logicalPathOf(folder);
  const candidate = logicalPathOf(path);
  return base === "/" || candidate === base || candidate.startsWith(`${base}/`);
}

function parentOf(path: string): string {
  const slash = path.lastIndexOf("/");
  if (slash <= 0) {
    return "/";
  }
  return path.slice(0, slash);
}

/** Resolves an import against the importing file's folder, or the home folder for `~/`; `undefined` if it cannot. */
function importPathOf(
  reference: string,
  options: { readonly importer: string; readonly home: string | undefined },
): string | undefined {
  if (reference.startsWith(HOME_PREFIX)) {
    if (options.home === undefined || options.home.length === 0) {
      return undefined;
    }
    return `${options.home}/${reference.slice(HOME_PREFIX.length)}`;
  }
  if (reference.startsWith("/")) {
    return reference;
  }
  return absolutePathOf([...parentOf(options.importer).split("/"), ...reference.split("/")]);
}

function compareBytes(left: Uint8Array, right: Uint8Array): number {
  for (let i = 0; i < Math.min(left.length, right.length); i += 1) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return left.length - right.length;
}

function rulePathsInByteOrder(paths: readonly string[]): readonly string[] {
  const encoder = new TextEncoder();
  return paths
    .map((path) => ({ path, bytes: encoder.encode(path) }))
    .sort((left, right) => compareBytes(left.bytes, right.bytes))
    .map(({ path }) => path);
}

function memoryEntryOf(file: MemoryFileText): string {
  const body = file.text.trim();
  if (body.length === 0) {
    return "";
  }
  return `\n\nContents of ${file.path} (${DESCRIPTIONS.get(file.type) ?? ""}):\n\n${body}`;
}

/** Keep the ordered prefix that fits, counting the same UTF-8 bytes the renderer emits. */
function createMemorySection(): MemorySection {
  const files: MemoryFileText[] = [];
  let bytes = MEMORY_SECTION_START_BYTES;
  let hasReachedLimit = false;
  return {
    files,
    get hasReachedLimit(): boolean {
      return hasReachedLimit;
    },
    append(file: MemoryFileText): boolean {
      if (hasReachedLimit) {
        return false;
      }
      const entryBytes = MEMORY_ENCODER.encode(memoryEntryOf(file)).byteLength;
      if (bytes + entryBytes > MAX_MEMORY_BYTES) {
        hasReachedLimit = true;
        return false;
      }
      bytes += entryBytes;
      files.push(file);
      return true;
    },
  };
}

/** The section appended to `agy`'s system prompt: each memory file under its path, as Claude Code gives it to Claude. */
function claudeMemorySectionOf(files: readonly MemoryFileText[] | undefined): string | undefined {
  const entries = (files ?? []).map(memoryEntryOf).join("");
  if (entries.length === 0) {
    return undefined;
  }
  return MEMORY_SECTION_START + entries;
}

export {
  claudeMemorySectionOf,
  createMemorySection,
  importPathOf,
  isInsideFolder,
  isTextFileName,
  logicalPathOf,
  type MemorySection,
  memoryImportsOf,
  rulePathsInByteOrder,
};
