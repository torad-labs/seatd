/**
 * A launch's session association, read using the option and subcommand grammar in its profile.
 * Unknown arguments never prevent the program from launching.
 */
import { END_OF_OPTIONS, isKnownOption, lastArgOf, type OptionGrammar } from "./codex-grammar.policy.ts";

interface CommandGrammar {
  readonly levels: Readonly<Record<SessionLevel, OptionGrammar>>;
  readonly execSubcommands: readonly string[];
  readonly sessionSubcommands: readonly string[];
  readonly resumeSubcommand: string;
  readonly otherRoot: readonly string[];
  readonly otherExec: readonly string[];
  readonly lastFlags: readonly string[];
  readonly sessionIdFormat: "uuid" | "text";
}

/** Hex digits in either case, as uuid's parser decodes them. */
const UUID_HYPHENATED = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/u;
const UUID_SIMPLE = /^[0-9a-fA-F]{32}$/u;
/** The URN prefix, which uuid's parser matches byte for byte, so only in lower case. */
const UUID_URN_PREFIX = "urn:uuid:";

/** The hex digits in the five hyphen-separated groups of a UUID: time_low, three of four, and the node. */
const UUID_TIME_LOW_DIGITS = 8;
const UUID_SHORT_GROUP_DIGITS = 4;
const UUID_NODE_DIGITS = 12;
const UUID_GROUP_LENGTHS: readonly number[] = [
  UUID_TIME_LOW_DIGITS,
  UUID_SHORT_GROUP_DIGITS,
  UUID_SHORT_GROUP_DIGITS,
  UUID_SHORT_GROUP_DIGITS,
  UUID_NODE_DIGITS,
];

/** The 32 hex digits in lower case, with the hyphens a rollout's file name spells them with. */
function hyphenate(hex: string): string {
  const groups: string[] = [];
  let start = 0;
  for (const length of UUID_GROUP_LENGTHS) {
    groups.push(hex.slice(start, start + length));
    start += length;
  }
  return groups.join("-");
}

/** The word without the braces or the `urn:uuid:` prefix that `Uuid::parse_str` takes around a hyphenated UUID. */
function unwrapUuid(word: string): string {
  if (word.startsWith(UUID_URN_PREFIX)) {
    return word.slice(UUID_URN_PREFIX.length);
  }
  if (word.startsWith("{") && word.endsWith("}")) {
    return word.slice(1, -1);
  }
  return word;
}

/**
 * The session id a resume's word names, as its rollout's file name spells it, hyphenated in lower case.
 * UUID profiles accept four shapes:
 * 32 hex digits, a hyphenated UUID, one wrapped in braces, or one after a lower-case `urn:uuid:`.
 * Its hex digits may be in either case. Undefined for any other word, which codex reads as a thread's
 * name, a session the daemon cannot name from the launch, so `URN:UUID:<id>`, a braced or URN-prefixed
 * run of 32 digits, and a word with any space around it name none.
 */
function sessionIdOf(word: string): string | undefined {
  if (UUID_SIMPLE.test(word)) {
    return hyphenate(word.toLowerCase());
  }
  const hyphenated = unwrapUuid(word);
  if (UUID_HYPHENATED.test(hyphenated)) {
    return hyphenated.toLowerCase();
  }
  return undefined;
}

/** Where a word of the command line is read: at the root, after `exec`, or after a `resume`. */
type SessionLevel = "root" | "exec" | "resume" | "exec resume";

/** A level a command word moves to: any but the root, which is where reading starts. */
type MovedLevel = Exclude<SessionLevel, "root">;

/** How many positional words each level takes: a prompt at the root and after `exec`, a session and a prompt after a `resume`. */
const POSITIONALS_AT: Readonly<Record<SessionLevel, number>> = {
  root: 1,
  exec: 1,
  resume: 2,
  "exec resume": 2,
};

/** True after a `resume` or `exec resume`, where words are positional and no subcommand follows. */
function isResumeLevel(level: SessionLevel): level is "resume" | "exec resume" {
  return level === "resume" || level === "exec resume";
}

/** The subcommands `exec` and the root declare besides the ones that move a level. */
function otherSubcommandsOf(level: "root" | "exec", grammar: CommandGrammar): readonly string[] {
  if (level === "root") {
    return grammar.otherRoot;
  }
  return grammar.otherExec;
}

/**
 * The level a command word moves to from the root or `exec`, or "none" when it runs no resume, as a
 * fork or another subcommand does; undefined for a word that is the prompt. A subcommand can follow
 * the prompt at either level: `codex hello resume` and `codex exec hello resume` resume there.
 */
function levelAfter(
  word: string,
  level: "root" | "exec",
  grammar: CommandGrammar,
): MovedLevel | "none" | undefined {
  if (level === "root" && grammar.execSubcommands.includes(word)) {
    return "exec";
  }
  if (word === grammar.resumeSubcommand) {
    if (level === "root") {
      return "resume";
    }
    return "exec resume";
  }
  if (grammar.sessionSubcommands.includes(word)) {
    return "none";
  }
  if (otherSubcommandsOf(level, grammar).includes(word)) {
    return "none";
  }
  return undefined;
}

/** What reading a launch's arguments has found so far. */
interface SessionScan {
  level: SessionLevel;
  readonly grammar: CommandGrammar;
  /** The positional words the current level has taken. */
  positionals: string[];
  /** After `--`, where every word is positional. */
  isPositionalOnly: boolean;
  hasLastOrWorktree: boolean;
}

/** The level a positional-looking word moves to; undefined where it is a prompt or a session word. */
function nextLevelOf(scan: SessionScan, word: string): MovedLevel | "none" | undefined {
  const { level } = scan;
  if (scan.isPositionalOnly || isResumeLevel(level)) {
    return undefined;
  }
  return levelAfter(word, level, scan.grammar);
}

/** Reads one word that is no option: it moves a level, or it is a positional word the level takes. */
function scanPositional(scan: SessionScan, word: string): "read" | "refused" {
  const next = nextLevelOf(scan, word);
  if (next === "none") {
    return "refused";
  }
  if (next !== undefined) {
    scan.level = next;
    scan.positionals = [];
    return "read";
  }
  scan.positionals.push(word);
  if (scan.positionals.length > POSITIONALS_AT[scan.level]) {
    return "refused";
  }
  return "read";
}

/** Whether an unparsed option could consume a word whose role otherwise appears known. */
function isOptionUncertain(arg: string, next: string | undefined, grammar: OptionGrammar): boolean {
  if (isKnownOption(arg, grammar)) {
    return true;
  }
  if (arg.startsWith("--") && arg.includes("=")) {
    return false;
  }
  if (!arg.startsWith("--") && arg.length > 2) {
    return false;
  }
  return next !== undefined && !next.startsWith("-");
}

/** Reads the argument at `index`; answers the index of the last argument it took, or "refused" when no session can be named. */
function scanArgument(scan: SessionScan, args: readonly string[], index: number): number | "refused" {
  const arg = args[index] ?? "";
  if (!scan.isPositionalOnly && arg === END_OF_OPTIONS) {
    scan.isPositionalOnly = true;
    return index;
  }
  if (!scan.isPositionalOnly && arg.length >= 2 && arg.startsWith("-")) {
    const last = lastArgOf(args, { index, grammar: scan.grammar.levels[scan.level] });
    if (last === "exits") {
      return "refused";
    }
    if (last === undefined) {
      // An option added by the program is unknown to seatd, never a refused launch.
      // A following word could be a new option's value rather than a session or subcommand.
      // Keep the association unknown until configuration describes that option's arity.
      if (isOptionUncertain(arg, args[index + 1], scan.grammar.levels[scan.level])) {
        return "refused";
      }
      return index;
    }
    scan.hasLastOrWorktree ||= scan.grammar.lastFlags.includes(arg);
    return last;
  }
  if (scanPositional(scan, arg) === "refused") {
    return "refused";
  }
  return index;
}

/**
 * The session association described by a profile's command grammar. Options consume their configured
 * values before positional words choose subcommands and a session. Unknown option arity, malformed
 * known values, unnamed session selectors and excess positional words leave the association unknown.
 * This lookup never rejects the program's launch or changes its arguments.
 */
function sessionOfGrammar(args: readonly string[], grammar: CommandGrammar): string | undefined {
  const scan: SessionScan = {
    level: "root",
    grammar,
    positionals: [],
    isPositionalOnly: false,
    hasLastOrWorktree: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const outcome = scanArgument(scan, args, index);
    if (outcome === "refused") {
      return undefined;
    }
    index = outcome;
  }
  const [named] = scan.positionals;
  if (isResumeLevel(scan.level) && !scan.hasLastOrWorktree && named !== undefined) {
    if (grammar.sessionIdFormat === "uuid") {
      return sessionIdOf(named);
    }
    return named;
  }
  return undefined;
}

export type { CommandGrammar };
export { sessionOfGrammar };
