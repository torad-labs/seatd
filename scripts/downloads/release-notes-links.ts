// Rewrites relative Markdown links in docs/releases/<version>.md to full GitHub tag blob URLs while leaving
// external URLs, fragment-only anchors, inline code spans and multi-line code blocks untouched.

const CODE_BLOCK_OPEN = /^ {0,3}(?<ticks>`{3,}|~{3,})/u;
const INLINE_CODE_SPLIT = /(?<codeSpan>`+[^`]*`+)/gu;
const INLINE_LINK_ONE = /(?<open>!?\[[^\]]*\]\()(?<url>[^)\s]+)(?<rest>(?:\s+"[^"]*")?\))/u;
const INLINE_LINK = new RegExp(INLINE_LINK_ONE.source, "gu");
const REFERENCE_LINK = /^(?<open> {0,3}\[[^\]]+\]:\s*)(?<url>\S+)/u;
const NON_RELATIVE_TARGET = /^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/iu;

interface ReleaseNotesLinkOptions {
  readonly sourcePath: string;
  readonly repository: string;
  readonly tag: string;
}

function directorySegmentsOf(sourcePath: string): readonly string[] {
  const parts = sourcePath.replaceAll("\\", "/").split("/").filter(Boolean);
  return parts.slice(0, -1);
}

function splitPathAndSuffix(url: string): { readonly pathPart: string; readonly suffix: string } {
  const queryIndex = url.indexOf("?");
  const hashIndex = url.indexOf("#");
  let cut = -1;
  if (queryIndex >= 0 && hashIndex >= 0) {
    cut = Math.min(queryIndex, hashIndex);
  } else if (queryIndex >= 0) {
    cut = queryIndex;
  } else if (hashIndex >= 0) {
    cut = hashIndex;
  }
  if (cut < 0) {
    return { pathPart: url, suffix: "" };
  }
  return { pathPart: url.slice(0, cut), suffix: url.slice(cut) };
}

function resolveRepositoryPath(baseSegments: readonly string[], rawPath: string): string | undefined {
  const isRooted = rawPath.startsWith("/");
  let stack: string[] = [...baseSegments];
  if (isRooted) {
    stack = [];
  }
  for (const part of rawPath.split("/")) {
    if (part !== "" && part !== ".") {
      if (part === "..") {
        if (stack.length === 0) {
          return undefined;
        }
        stack.pop();
      } else {
        stack.push(part);
      }
    }
  }
  if (stack.length === 0) {
    return undefined;
  }
  return stack.join("/");
}

function rewriteTargetUrl(
  url: string,
  baseSegments: readonly string[],
  options: ReleaseNotesLinkOptions,
): string {
  if (NON_RELATIVE_TARGET.test(url)) {
    return url;
  }
  const { pathPart, suffix } = splitPathAndSuffix(url);
  if (pathPart.length === 0) {
    return url;
  }
  const resolved = resolveRepositoryPath(baseSegments, pathPart);
  if (resolved === undefined) {
    return url;
  }
  return `https://github.com/${options.repository}/blob/${options.tag}/${resolved}${suffix}`;
}

function rewriteOutsideInlineCode(
  line: string,
  baseSegments: readonly string[],
  options: ReleaseNotesLinkOptions,
): string {
  const refMatch = REFERENCE_LINK.exec(line);
  if (refMatch?.groups?.open !== undefined && refMatch.groups.url !== undefined) {
    const rewrittenRef = rewriteTargetUrl(refMatch.groups.url, baseSegments, options);
    return `${refMatch.groups.open}${rewrittenRef}${line.slice(refMatch[0].length)}`;
  }
  return line
    .split(INLINE_CODE_SPLIT)
    .map((segment) => {
      if (segment.startsWith("`") && segment.endsWith("`")) {
        return segment;
      }
      return segment.replace(INLINE_LINK, (whole: string) => {
        const groups = INLINE_LINK_ONE.exec(whole)?.groups;
        if (groups?.open === undefined || groups.url === undefined || groups.rest === undefined) {
          return whole;
        }
        const rewritten = rewriteTargetUrl(groups.url, baseSegments, options);
        return `${groups.open}${rewritten}${groups.rest}`;
      });
    })
    .join("");
}

function closingPatternOf(delimiter: string): RegExp {
  const char = delimiter[0] ?? "`";
  return new RegExp(`^ {0,3}${char}{${delimiter.length},}\\s*$`, "u");
}

function rewriteReleaseNotesLinks(markdown: string, options: ReleaseNotesLinkOptions): string {
  const baseSegments = directorySegmentsOf(options.sourcePath);
  let activeClose: RegExp | undefined;
  return markdown
    .split("\n")
    .map((line) => {
      if (activeClose !== undefined) {
        if (activeClose.test(line)) {
          activeClose = undefined;
        }
        return line;
      }
      const opened = CODE_BLOCK_OPEN.exec(line);
      if (opened?.groups?.ticks !== undefined) {
        activeClose = closingPatternOf(opened.groups.ticks);
        return line;
      }
      return rewriteOutsideInlineCode(line, baseSegments, options);
    })
    .join("\n");
}

export type { ReleaseNotesLinkOptions };
export { rewriteReleaseNotesLinks };
