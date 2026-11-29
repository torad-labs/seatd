import { END_OF_OPTIONS, lastArgOf, type OptionGrammar } from "./codex-grammar.policy.ts";
import type { LaunchedCommand } from "./harness.types.ts";

/** Optional CLI facts supplied by a profile, never a program admission rule. */
interface CodexWorkingDirectoryRules {
  readonly shortFlag: string;
  readonly longFlag: string;
  readonly worktreeFlag: string;
  readonly execSubcommands: readonly string[];
  readonly sessionSubcommands: readonly string[];
  readonly rootOptions: OptionGrammar;
}

interface SimpleWorkingDirectoryRules {
  readonly flags: readonly string[];
}

type WorkingDirectoryRules = CodexWorkingDirectoryRules | SimpleWorkingDirectoryRules;

/**
 * The working root an argument names, and the index of the last argument it took: `-C` or `--cd` with
 * the next argument, `--cd=DIR`, `-CDIR` or `-C=DIR`. Its root is undefined when it names no directory,
 * as a flag given last or followed by another flag does. Undefined for an argument that names none.
 */
function workingRootAt(
  args: readonly string[],
  index: number,
  rules: CodexWorkingDirectoryRules,
): { readonly root: string | undefined; readonly last: number } | undefined {
  const arg = args[index] ?? "";
  if (arg === rules.shortFlag || arg === rules.longFlag) {
    const next = args[index + 1];
    if (next === undefined || next.startsWith("-")) {
      return { root: undefined, last: index };
    }
    return { root: next, last: index + 1 };
  }
  if (arg.startsWith(`${rules.longFlag}=`)) {
    return { root: arg.slice(rules.longFlag.length + 1), last: index };
  }
  if (arg.startsWith(rules.shortFlag)) {
    const attached = arg.slice(rules.shortFlag.length);
    if (attached.startsWith("=")) {
      return { root: attached.slice(1), last: index };
    }
    return { root: attached, last: index };
  }
  return undefined;
}

/** What a codex command line says about its working root. */
interface WorkingRootArgs {
  /** Each root named, in order; undefined for one that names no directory. */
  readonly named: readonly (string | undefined)[];
  /** True when codex may choose the directory itself: a managed worktree, or a session's own. */
  readonly isChosenByCodex: boolean;
}

/** What reading the root's options has found so far, apart from the roots named. */
interface RootScan {
  readonly named: (string | undefined)[];
  readonly rules: CodexWorkingDirectoryRules;
  subcommand: "exec" | "session" | undefined;
  /** An option this reading does not know was met, so the words after it are not read for what they are. */
  isUnread: boolean;
  isSessionWordUnread: boolean;
}

/**
 * Reads one argument that is no working root, by what the root's options take; answers the index of
 * the last argument it took. A word after the subcommand is not read, and one after an option this
 * reading does not know is read only for a `resume` or `fork` among them.
 */
function scanRootArgument(scan: RootScan, args: readonly string[], index: number): number {
  const arg = args[index] ?? "";
  if (scan.subcommand !== undefined) {
    return index;
  }
  if (scan.isUnread) {
    scan.isSessionWordUnread ||= scan.rules.sessionSubcommands.includes(arg);
    return index;
  }
  if (arg.length < 2 || !arg.startsWith("-")) {
    if (scan.rules.execSubcommands.includes(arg)) {
      scan.subcommand = "exec";
    } else if (scan.rules.sessionSubcommands.includes(arg)) {
      scan.subcommand = "session";
    }
    return index;
  }
  const last = lastArgOf(args, { index, grammar: scan.rules.rootOptions });
  if (last === undefined) {
    scan.isUnread = true;
    return index;
  }
  if (last === "exits") {
    return index;
  }
  return last;
}

/**
 * Reads the root's options by what each takes, so a word that is an option's value is never taken for
 * a subcommand. A subcommand can follow the prompt there: `codex hello fork` forks. Once a subcommand
 * is found its own arguments only name roots or a worktree. A root option this reading does not know
 * leaves the words after it unread for what they are, and any `resume` or `fork` among them is then
 * taken for the interactive one.
 */
function workingRootArgs(args: readonly string[], rules: CodexWorkingDirectoryRules): WorkingRootArgs {
  const scan: RootScan = {
    named: [],
    rules,
    subcommand: undefined,
    isUnread: false,
    isSessionWordUnread: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === END_OF_OPTIONS) {
      break;
    }
    if (arg === rules.worktreeFlag || arg.startsWith(`${rules.worktreeFlag}=`)) {
      return { named: scan.named, isChosenByCodex: true };
    }
    const working = workingRootAt(args, index, rules);
    if (working === undefined) {
      index = scanRootArgument(scan, args, index);
    } else {
      scan.named.push(working.root);
      index = working.last;
    }
  }
  const isSession =
    scan.subcommand === "session" || (scan.subcommand === undefined && scan.isSessionWordUnread);
  // A named root is the directory an interactive resume or fork runs in, so only one with none moves.
  return { named: scan.named, isChosenByCodex: isSession && scan.named.length === 0 };
}

/** The directory a named root is, taken from the start directory when relative; undefined when it is not placed. */
function resolveRoot(named: string | undefined, startDir: string): string | undefined {
  if (named === undefined || named.length === 0 || named.startsWith("~")) {
    return undefined;
  }
  if (named.startsWith("/")) {
    return named;
  }
  let base = startDir;
  if (startDir.endsWith("/")) {
    base = startDir.slice(0, -1);
  }
  return `${base}/${named}`;
}

function simpleFlagRootAt(
  args: readonly string[],
  index: number,
  flags: readonly string[],
): { readonly root: string | undefined; readonly last: number } | undefined {
  const arg = args[index] ?? "";
  if (flags.includes(arg)) {
    const next = args[index + 1];
    if (next === undefined || next.startsWith("-")) {
      return { root: undefined, last: index };
    }
    return { root: next, last: index + 1 };
  }
  const inline = flags.find((flag) => arg.startsWith(`${flag}=`));
  if (inline !== undefined) {
    return { root: arg.slice(inline.length + 1), last: index };
  }
  const shortAttached = flags.find((flag) => flag.length === 2 && arg.startsWith(flag) && arg.length > 2);
  if (shortAttached !== undefined) {
    return { root: arg.slice(shortAttached.length), last: index };
  }
  return undefined;
}

function workDirFromSimpleFlags(launch: LaunchedCommand, flags: readonly string[]): string | undefined {
  let latest: string | undefined;
  let hasNamed = false;
  for (let index = 0; index < launch.args.length; index += 1) {
    const arg = launch.args[index] ?? "";
    if (arg === END_OF_OPTIONS) {
      break;
    }
    const matched = simpleFlagRootAt(launch.args, index, flags);
    if (matched !== undefined) {
      hasNamed = true;
      latest = resolveRoot(matched.root, launch.workDir);
      index = matched.last;
    }
  }
  if (!hasNamed) {
    return launch.workDir;
  }
  return latest;
}

/**
 * The directory a process launched under `rules` works in; undefined when it may work anywhere, because
 * its launch names a root that cannot be placed or lets the harness choose the directory itself.
 */
function workDirFromRules(launch: LaunchedCommand, rules: WorkingDirectoryRules): string | undefined {
  if ("flags" in rules) {
    return workDirFromSimpleFlags(launch, rules.flags);
  }
  const { named, isChosenByCodex } = workingRootArgs(launch.args, rules);
  if (isChosenByCodex) {
    return undefined;
  }
  if (named.length === 0) {
    return launch.workDir;
  }
  const [first, ...rest] = named.map((root) => resolveRoot(root, launch.workDir));
  if (first === undefined || rest.some((root) => root !== first)) {
    return undefined;
  }
  return first;
}

export type { WorkingDirectoryRules };
export { workDirFromRules };
