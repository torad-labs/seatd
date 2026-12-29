// The rules of the public export's private markers file (export-oss.ts says what each line is), and the refusal the
// export stops with. Nothing here reads a file or a process; export-oss.ts reads the markers file and hands its text.
import { ALLOWANCES, type Allowance, SHAPES, type Shape } from "./export-allowlist.ts";
import { canonical } from "./export-names.ts";

const ALLOW_RULE = /^allow\s+(?<kind>[a-z][a-z0-9-]*)\s+(?<glob>\S+)\s+(?<form>\/.+\/)$/u;
const EXCLUDE_RULE = /^exclude\s+(?<path>\S.*)$/u;
const RULE = /^(?<kind>[a-z][a-z0-9-]*)\s+(?<marker>.+)$/u;
const REGEX_RULE = /^\/(?<source>.+)\/$/u;
const SPACES = /\s+/u;
/** The characters a regex gives a meaning to, which a marker read as words matches as themselves. */
const REGEX_SYNTAX = /[.*+?^${}()|[\]\\]/gu;
const RULE_FORMS =
  "`<class> <words>`, `<class> /<regex>/`, `allow <class> <glob> /<regex>/` or `exclude <path>`";

/** A refusal: the export stops with exit 2, and says why in words that hold no value it read or was given. */
class Refusal extends Error {}

/** An allowance with its glob compiled. */
interface Allowed extends Allowance {
  readonly matcher: Bun.Glob;
}

/** What the sweep looks for, the uses of it that may be published, and what the copy leaves out. */
interface Rules {
  readonly shapes: readonly Shape[];
  readonly allowances: readonly Allowed[];
  readonly excludes: readonly string[];
}

/** A rule one line gives: a marker, an allowance, or a path the copy leaves out. */
type Rule = Shape | Allowance | { readonly excluded: string };

/** `text` with each character a regex gives a meaning to matched as itself. */
function literal(text: string): string {
  return text.replace(REGEX_SYNTAX, String.raw`\$&`);
}

/**
 * A marker the markers file names as words, matched whole: no letter, digit or `_` touches either end. Its words are
 * put in canonical form, and NFKC, so they match a text a marker is looked for in whichever form it is in.
 */
function wordsPattern(marker: string): RegExp {
  const words = marker.normalize("NFKC").split(SPACES).map(literal);
  return new RegExp(String.raw`(?<![\p{L}\p{N}_])${words.join(String.raw`\s+`)}(?![\p{L}\p{N}_])`, "giu");
}

/**
 * A regex the markers file gives between slashes, put in canonical form, NFC, as every text it is matched with is.
 * Its error never repeats the regex.
 */
function regexOf(text: string): RegExp {
  const source = canonical(REGEX_RULE.exec(text)?.groups?.source ?? "");
  try {
    return new RegExp(source, "gu");
  } catch (failure) {
    throw new Refusal("its regex is not one JavaScript reads", { cause: failure });
  }
}

function markerPattern(marker: string): RegExp {
  if (REGEX_RULE.test(marker)) {
    return regexOf(marker);
  }
  return wordsPattern(marker);
}

function allowedOf(allowance: Allowance): Allowed {
  return { ...allowance, matcher: new Bun.Glob(canonical(allowance.glob)) };
}

/** The path an `exclude` line names, relative to the tree and with no `..`, as git writes it. */
function excludedOf(path: string): { readonly excluded: string } {
  const parts = path.split("/").filter((part) => part !== "" && part !== ".");
  if (path.startsWith("/") || parts.includes("..") || parts.length === 0) {
    throw new Refusal("an excluded path is relative to the tree, has no .. and is not the whole tree");
  }
  return { excluded: canonical(parts.join("/")) };
}

/** The rule one line gives, or undefined for a blank line or a comment. */
function ruleOf(line: string): Rule | undefined {
  if (line === "" || line.startsWith("#")) {
    return undefined;
  }
  const excluded = EXCLUDE_RULE.exec(line)?.groups?.path;
  if (excluded !== undefined) {
    return excludedOf(excluded);
  }
  const allow = ALLOW_RULE.exec(line)?.groups;
  if (allow?.kind !== undefined && allow.glob !== undefined && allow.form !== undefined) {
    return { kind: allow.kind, glob: allow.glob, form: regexOf(allow.form) };
  }
  const rule = RULE.exec(line)?.groups;
  if (
    rule?.kind === undefined ||
    rule.marker === undefined ||
    rule.kind === "allow" ||
    rule.kind === "exclude"
  ) {
    throw new Refusal(`a rule is ${RULE_FORMS}`);
  }
  return { kind: rule.kind, pattern: markerPattern(rule.marker) };
}

/** The rule of line `index` of the markers file, or a refusal naming the line and never its text. */
function numberedRuleOf(line: string, index: number): Rule | undefined {
  try {
    return ruleOf(line.trim());
  } catch (failure) {
    let reason = "it cannot be read";
    if (failure instanceof Refusal) {
      reason = failure.message;
    }
    throw new Refusal(`the markers file:${index + 1}: ${reason}`, { cause: failure });
  }
}

/** The rules of the markers file whose text is `text`; a refusal when it names no path to leave out. */
function rulesOf(text: string): Rules {
  const shapes: Shape[] = [...SHAPES];
  const allowances: Allowed[] = ALLOWANCES.map(allowedOf);
  const excludes: string[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    const rule = numberedRuleOf(line, index);
    if (rule !== undefined && "excluded" in rule) {
      excludes.push(rule.excluded);
    } else if (rule !== undefined && "pattern" in rule) {
      shapes.push(rule);
    } else if (rule !== undefined) {
      allowances.push(allowedOf(rule));
    }
  }
  if (excludes.length === 0) {
    throw new Refusal("the markers file has no exclude line; it names the private paths the copy leaves out");
  }
  return { shapes, allowances, excludes };
}

export { type Allowed, Refusal, type Rules, rulesOf };
