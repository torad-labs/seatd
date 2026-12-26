import type { Specifier } from "./acp-permission-rule.policy.ts";

/* Which paths a rule's pattern names, once a path is spelled out (`acp-permission-rules.policy.ts`). */

const REGEX_SPECIAL = /[.+^$|()]/gu;

function isInside(path: string, folder: string): boolean {
  return folder === "/" || path === folder || path.startsWith(`${folder}/`);
}

/**
 * The source for the stars at `index` and how many characters they take. `**` is a globstar only as a whole part of
 * the path; inside a part (`logs**`) it is one `*`.
 */
function starsSourceOf(pattern: string, index: number): { readonly source: string; readonly width: number } {
  let width = 1;
  while (pattern[index + width] === "*") {
    width += 1;
  }
  const isWholePart = (index === 0 || pattern[index - 1] === "/") && width === 2;
  if (isWholePart && pattern[index + width] === "/") {
    // `**/` is any number of folders, none included: `a/**/b` names `a/b` too.
    return { source: "(?:.*/)?", width: 3 };
  }
  if (isWholePart && index + width === pattern.length) {
    return { source: ".*", width };
  }
  return { source: "[^/]*", width };
}

function globSourceOf(pattern: string): string {
  let source = "";
  let index = 0;
  while (index < pattern.length) {
    const char = pattern[index] ?? "";
    let width = 1;
    if (char === "*") {
      const stars = starsSourceOf(pattern, index);
      source += stars.source;
      ({ width } = stars);
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(REGEX_SPECIAL, "\\$&");
    }
    index += width;
  }
  return source;
}

/**
 * Whether `path` matches the pattern. A pattern with no glob names a place and everything under it. A glob names only
 * what it matches when it allows, and, gitignore-style, everything under what it matches when it denies or asks;
 * `isLoose` is that wider reading, letter case ignored too.
 */
function matchesPattern(path: string, pattern: string, isLoose: boolean): boolean {
  let flags = "u";
  if (isLoose) {
    flags = "iu";
  }
  const source = globSourceOf(pattern);
  if (new RegExp(`^${source}$`, flags).test(path)) {
    return true;
  }
  const isGlob = pattern.includes("*") || pattern.includes("?");
  return (isLoose || !isGlob) && new RegExp(`^${source}/`, flags).test(path);
}

/** The same for a rule's path, whose pattern may start at the folder the session works in, which is no glob itself. */
function matchesPathRule(path: string, rule: PathRule, isLoose: boolean): boolean {
  const { specifier, workPlaces } = rule;
  if (!specifier.isInWorkFolder) {
    return matchesPattern(path, specifier.pattern, isLoose);
  }
  return workPlaces.some((folder) => {
    if (folder === "/") {
      return matchesPattern(path, specifier.pattern, isLoose);
    }
    return (
      isInside(path, folder) && matchesPattern(path.slice(folder.length) || "/", specifier.pattern, isLoose)
    );
  });
}

interface PathRule {
  readonly specifier: Extract<Specifier, { readonly kind: "path" }>;
  readonly workPlaces: readonly string[];
}

export { isInside, matchesPathRule };
