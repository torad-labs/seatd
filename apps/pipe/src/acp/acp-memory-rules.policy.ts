import { isJsonRecord } from "./acp-json.policy.ts";
import { logicalPathOf } from "./acp-memory.policy.ts";

const FRONTMATTER_START = /^\u{FEFF}?---\s*\n/u;
const FRONTMATTER_MARK = "---";
const SCOPE_HINT = /paths|globs/u;
const RULE_DIRECTORY = "/.claude/rules/";

function hasScope(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  return value !== undefined && value !== null && value !== "";
}

function frontmatterHasScope(metadata: string): boolean {
  try {
    const parsed = Bun.YAML.parse(metadata);
    if (isJsonRecord(parsed)) {
      // Bun shares alias targets; only inspect the two top-level values, without traversing their contents.
      return (
        (Object.hasOwn(parsed, "paths") && hasScope(parsed.paths)) ||
        (Object.hasOwn(parsed, "globs") && hasScope(parsed.globs))
      );
    }
  } catch (error: unknown) {
    // An unreadable mapping may still have a scope. Look for scope names rather than injecting it globally.
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
  }
  return SCOPE_HINT.test(metadata);
}

/** Never inject a rule whose scope cannot be applied. */
function ruleBodyOf(text: string): string | undefined {
  const opening = FRONTMATTER_START.exec(text);
  if (opening === null) {
    return text;
  }
  // Match Claude Code's first subsequent delimiter without retrying a regex at every blank line.
  const start = opening[0].length;
  const close = text.indexOf(FRONTMATTER_MARK, start);
  if (close < 0) {
    if (frontmatterHasScope(text.slice(start))) {
      return undefined;
    }
    return text;
  }
  if (frontmatterHasScope(text.slice(start, close))) {
    return undefined;
  }
  return text.slice(close + FRONTMATTER_MARK.length).trimStart();
}

function isRuleImport(path: string, real: string, ruleRealPaths: ReadonlySet<string>): boolean {
  return (
    ruleRealPaths.has(real) || logicalPathOf(path).includes(RULE_DIRECTORY) || real.includes(RULE_DIRECTORY)
  );
}

export { isRuleImport, ruleBodyOf };
