// What the public export finds in the copy it wrote, from the entries git gave it (export-copy.ts), and the one
// function every path it prints passes through. A finding is a class and a path, never what matched. A path that
// holds a marker, a shape or a credential anywhere, in one name or across several, prints as its class and a short
// hash of the path, `<redacted:class:hash>`, so the person who runs the export can find the file in their own tree by
// hashing its path, and the report names none of it.
import { folderOf } from "../folder-path.ts";
import type { Shape } from "./export-allowlist.ts";
import type { Copied } from "./export-copy.ts";
import { foldersOf, isLinkInCopy, type Tree } from "./export-links.ts";
import { keyOf, markerForms, nameOf, textOf } from "./export-names.ts";
import type { Rules } from "./export-rules.ts";
import { isBinary, viewsOf } from "./export-views.ts";

/** The pseudo-path of a credential gitleaks found where the export cannot say which path it is in. */
const UNATTRIBUTED = "<unattributed>";
const LINK_MODE = "120000";
/** The last control character, and DEL, past which every code is a byte past ASCII. */
const LAST_CONTROL = 0x1f;
const DELETE = 0x7f;
const C_ESCAPES: Readonly<Record<string, string>> = Object.fromEntries([
  ["\u0007", "\\a"],
  ["\b", "\\b"],
  ["\t", "\\t"],
  ["\n", "\\n"],
  ["\u000b", "\\v"],
  ["\f", "\\f"],
  ["\r", "\\r"],
  ['"', '\\"'],
  ["\\", "\\\\"],
]);
const OCTAL = 8;
const OCTAL_DIGITS = 3;
/** How many hex digits of a path's SHA-256 a redacted path prints: enough to find it, none of it readable. */
const HASH_DIGITS = 12;

/** One finding: a class, and a path relative to the copy (each byte read as one character), or the path list. */
interface Hit {
  readonly kind: string;
  readonly path: string;
}

/** A span of a text a match or an allowance covers. */
interface Span {
  readonly start: number;
  readonly end: number;
}

/** The spans of `text` the allowed forms of `shape`'s class cover for the file at `path`, merged and sorted. */
function allowedSpans(
  text: string,
  { shape, path, rules }: { shape: Shape; path: string; rules: Rules },
): Span[] {
  const spans = rules.allowances
    .filter((allowance) => allowance.kind === shape.kind && allowance.matcher.match(textOf(path)))
    .flatMap((allowance) => [...text.matchAll(allowance.form)])
    .map((match) => ({ start: match.index, end: match.index + match[0].length }))
    .sort((one, other) => one.start - other.start);
  const merged: Span[] = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last !== undefined && span.start <= last.end) {
      merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, span.end) };
    } else {
      merged.push(span);
    }
  }
  return merged;
}

/**
 * Whether a match of `shape` in `text` lies outside every allowed form of its class for the file at `path`. Matches
 * and merged allowed spans are both in order of their start, so one sweep through each decides, in linear time.
 */
function hasHit(text: string, { shape, path, rules }: { shape: Shape; path: string; rules: Rules }): boolean {
  if (shape.literal !== undefined && !text.includes(shape.literal)) {
    return false;
  }
  const matches = [...text.matchAll(shape.pattern)].filter((match) => match[0] !== "");
  if (matches.length === 0) {
    return false;
  }
  const spans = allowedSpans(text, { shape, path, rules });
  let next = 0;
  return matches.some((match) => {
    const end = match.index + match[0].length;
    while (next < spans.length && (spans[next]?.end ?? 0) < end) {
      next += 1;
    }
    const span = spans[next];
    return span === undefined || span.start > match.index;
  });
}

/**
 * The classes found in any of `texts`, read as the file at `path`: each text in canonical form, and in NFKC too, so a
 * marker in a compatibility form, a fullwidth letter or a ligature, is found as the plain letters.
 */
function classesIn(texts: readonly string[], { path, rules }: { path: string; rules: Rules }): string[] {
  const forms = [...new Set(texts.flatMap(markerForms))];
  const found = rules.shapes.filter((shape) => forms.some((text) => hasHit(text, { shape, path, rules })));
  return [...new Set(found.map((shape) => shape.kind))];
}

/** The hits of one copied entry: in every view of its bytes, or for a link in its target and where it reaches. */
function hitsOfEntry({ entry, bytes }: Copied, { rules, tree }: { rules: Rules; tree: Tree }): Hit[] {
  const kinds: string[] = [];
  if (entry.mode === LINK_MODE) {
    if (!isLinkInCopy(entry.path, keyOf(bytes), tree)) {
      kinds.push("symlink");
    }
  } else if (isBinary(bytes)) {
    kinds.push("binary");
  }
  kinds.push(...classesIn(viewsOf(bytes), { path: entry.path, rules }));
  return kinds.map((kind) => ({ kind, path: entry.path }));
}

/** The classes a path holds, in any of its names or across them, as the path's text reads it. */
function pathClasses(path: string, rules: Rules): string[] {
  return classesIn(viewsOf(nameOf(path)), { path, rules });
}

/**
 * The hits every path in `paths` holds, a folder's included, each under the shortest path that holds it: a folder
 * named for a marker is one hit, not one more for each file in it.
 */
function hitsOfNames(paths: readonly string[], rules: Rules): Hit[] {
  return [...paths, ...foldersOf(paths)].flatMap((path) => {
    const inherited = new Set(pathClasses(folderOf(path), rules));
    return pathClasses(path, rules)
      .filter((kind) => !inherited.has(kind))
      .map((kind) => ({ kind, path }));
  });
}

/** Every marker and shape hit in `copied`: in each file's views, in each link's target and reach, and in each path. */
function markerHits(copied: readonly Copied[], rules: Rules): Hit[] {
  const paths = copied.map(({ entry }) => entry.path);
  const folders = new Set(foldersOf(paths));
  const held = new Set([...paths, ...folders]);
  const links = new Map(
    copied
      .filter(({ entry }) => entry.mode === LINK_MODE)
      .map(({ entry, bytes }) => [entry.path, keyOf(bytes)]),
  );
  const tree = { links, held, folders };
  return [...copied.flatMap((each) => hitsOfEntry(each, { rules, tree })), ...hitsOfNames(paths, rules)];
}

function escapedCharacter(character: string): string {
  const known = C_ESCAPES[character];
  if (known !== undefined) {
    return known;
  }
  if (isQuoted(character)) {
    return `\\${(character.codePointAt(0) ?? 0).toString(OCTAL).padStart(OCTAL_DIGITS, "0")}`;
  }
  return character;
}

/** Whether git quotes `character` in a path: a control, a quote, a backslash, or a byte past ASCII. */
function isQuoted(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return code <= LAST_CONTROL || code >= DELETE || character === '"' || character === "\\";
}

/** `path`, each byte read as one character, as git quotes one: C escapes and octal bytes in double quotes. */
function quoted(path: string): string {
  if (![...path].some(isQuoted)) {
    return path;
  }
  return `"${[...path].map(escapedCharacter).join("")}"`;
}

/** The first HASH_DIGITS hex digits of the SHA-256 of `path`'s bytes. */
function hashOf(path: string): string {
  return new Bun.CryptoHasher("sha256").update(nameOf(path)).digest("hex").slice(0, HASH_DIGITS);
}

/**
 * How `path` is printed, the one form every path in the report takes: as git quotes it, or, when it holds a marker, a
 * shape or a credential anywhere (`marked` gives the class, the first if several), as <redacted:class:hash>.
 */
function rendered(path: string, marked: string | undefined): string {
  if (path === UNATTRIBUTED) {
    return path;
  }
  if (marked !== undefined) {
    return `<redacted:${marked}:${hashOf(path)}>`;
  }
  return quoted(path);
}

/** The class a credential finding redacts its path under, or undefined for any other finding. */
function credentialClass(hit: Hit): "credential" | undefined {
  if (hit.kind.startsWith("gitleaks:")) {
    return "credential";
  }
  return undefined;
}

/**
 * The lines of the report: each hit once, sorted, then the summary, which counts them. A path is redacted when
 * the path holds a marker or a shape itself, or a credential finding names it, since gitleaks cannot say whether the
 * credential was in the path or in the file. When a credential finding names no path the export can tell, every path
 * in the report is redacted, since any of them may hold it.
 */
function reportOf(hits: readonly Hit[], rules: Rules): string[] {
  const isEveryPathRedacted = hits.some((hit) => hit.path === UNATTRIBUTED);
  const marked = new Map<string, string>();
  for (const hit of hits) {
    const kind = pathClasses(hit.path, rules)[0] ?? credentialClass(hit);
    if (kind !== undefined && !marked.has(hit.path)) {
      marked.set(hit.path, kind);
    }
  }
  const classOf = (path: string): string | undefined => {
    const kind = marked.get(path);
    if (kind === undefined && isEveryPathRedacted) {
      return "credential";
    }
    return kind;
  };
  const lineOf = (hit: Hit): string => `HIT\t${hit.kind}\t${rendered(hit.path, classOf(hit.path))}`;
  const lines = [...new Set(hits.map(lineOf))].sort();
  return [...lines, `summary: ${lines.length} hits`];
}

export { type Hit, markerHits, reportOf, UNATTRIBUTED };
