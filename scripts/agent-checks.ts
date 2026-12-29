// The hook Claude Code runs before each Bash command in this repository (.claude/settings.json). It keeps an agent to
// the one check CLAUDE.md asks for: `bun run check:changed`, once, by the session that owns the change. In four days
// of December 2026 agents here started 2,133 test runs of their own, 1,030 pre-reviews and 238 sweeps, against rules
// that already asked for less. It also stops a pull request for a few lines, which belong in the branch already open.
//
// Commands are read by position, so a commit message or a search that holds the words passes. CHECKS_ASKED_FOR=1
// before a command lets it through, for a run the person asked for.

import { programRun } from "./program-run.ts";

/** A pull request that changes fewer lines than this is a small fix. */
const SMALL_CHANGE_LINES = 50;
const WORKSPACE = "seatd-workspace";
const ASKED = /(?:^|\s)CHECKS_ASKED_FOR=1\s/u;
const HEREDOC =
  /<<-?\s*(?<quote>['"]?)(?<mark>\w+)\k<quote>(?<rest>[^\n]*)\n[\s\S]*?\n[ \t]*\k<mark>(?=\n|$)/gu;
const SHELL_BODY = /\s-[a-z]*c\s+(?<quote>['"])(?<body>[\s\S]*?)\k<quote>/gu;
const QUOTED = /'[^']*'|"(?:\\.|[^"\\])*"/gu;
const SEPARATOR = /[;&|\n(){}`]|\b(?:do|then|else)\b|\s--\s/u;
/** What may stand before a program: assignments, and the programs that only start another. */
const LEAD = /^\s*(?:(?:\w+=\S*|time|exec|env|nohup|command|nice|timeout\s+\S+)\s+)*/u;
const CHANGES = /^\s*cd\s+(?<folder>[^\s;&|]+)/u;
/** What stands for a quoted text while a command line is split: its place among the quoted texts. */
const HELD = /'(?<place>\d+)'/gu;

const OWN_CHECK =
  /^(?:(?:\S*\/)?bun\s+(?:run\s+)?(?:check:changed\b|scripts\/check-changed\.ts)|rig-check\b)/u;
const PULL_REQUEST = /^gh\s+pr\s+create\b/u;
const TOOL_FIXES = /\s--(?:write|fix|update-all|version|help)\b/u;
const OTHER_CHECKS: readonly RegExp[] = [
  /^(?:\S*\/)?bun\s+(?:--\S+\s+)*test\b/u,
  /^(?:\S*\/)?bun\s+run\s+(?:--\S+\s+)*(?:test|check|typecheck|pre-review(?::rig)?|sweep:\S+)(?=\s|$)/u,
  /^(?:\S*\/)?bun\s+(?:run\s+)?(?:\.\/)?scripts\/(?:check|test-full|pre-review-tests|sweep-acp-model)\.ts\b/u,
  /^(?:(?:ba)?sh\s+)?(?:\.\/)?scripts\/(?:remote-check|container-check|sweep-acp-model-rig)\.sh\b/u,
  /^(?:(?:\S*\/)?bunx?\s+(?:--bun\s+)?(?:x\s+)?(?:--\S+\s+)*|(?:\S*\/)?node_modules\/\.bin\/)?(?:tsc|biome|knip|depcruise|ast-grep\s+scan)(?=\s|$)/u,
];

const ONE_CHECK =
  "This repository is checked once per change, when all its code is written: `bun run check:changed`. It covers only " +
  "the changed files and doesn't repeat a test that passed; name files after it to check only those. CI runs the rest. " +
  "If the person asked for this very run, put CHECKS_ASKED_FOR=1 before it.";
const WRITE_ONLY =
  "A subagent writes the code and its tests, commits, and reports. It runs no check: the session that started it checks " +
  "the whole change once. If the person asked for this very run, put CHECKS_ASKED_FOR=1 before it.";
const smallChange = (lines: number): string =>
  `This change is ${lines} lines, so it gets no pull request of its own. Commit it to the branch already open, or leave ` +
  "the commit for the next one. If the person asked for this pull request, put CHECKS_ASKED_FOR=1 before the command.";

/** One simple command of a command line, and the folder it runs in when the line changes to one first. */
interface Step {
  readonly text: string;
  readonly folder: string;
}

/**
 * The simple commands of `command`, with heredoc bodies left out, `sh -c` bodies read, and quoted text read only in
 * the folder a `cd` names.
 */
function stepsOf(command: string, cwd: string): Step[] {
  const quoted: string[] = [];
  const plain = command
    .replace(HEREDOC, "$<rest>")
    .replace(SHELL_BODY, " ; $<body> ; ")
    .replace(QUOTED, (text) => `'${quoted.push(text.slice(1, -1)) - 1}'`);
  let folder = cwd;
  const steps: Step[] = [];
  for (const part of plain.split(SEPARATOR)) {
    const target = CHANGES.exec(part)?.groups?.folder?.replace(
      HELD,
      (_held, place: string) => quoted[Number(place)] ?? "",
    );
    if (target === undefined) {
      steps.push({ text: part.replace(LEAD, ""), folder });
    } else if (target.startsWith("/")) {
      folder = target;
    } else {
      folder = `${folder}/${target}`;
    }
  }
  return steps;
}

/** What the hook knows of a Bash call. */
interface Call {
  readonly command: string;
  readonly cwd: string;
  readonly isSubagent: boolean;
}

/** What the hook asks git of the folder a command runs in. */
interface Checkout {
  /** Whether the folder is in a checkout of this repository, since a session here also works in others. */
  isOurs(folder: string): boolean;
  /** How many lines the folder's branch changes against main. */
  changedLines(folder: string): number;
}

function stepRefusalOf({ text, folder }: Step, isSubagent: boolean, checkout: Checkout): string | undefined {
  const isOtherCheck = !TOOL_FIXES.test(text) && OTHER_CHECKS.some((pattern) => pattern.test(text));
  const isCheck = isOtherCheck || (isSubagent && OWN_CHECK.test(text));
  const isPullRequest = PULL_REQUEST.test(text);
  if (!((isCheck || isPullRequest) && checkout.isOurs(folder))) {
    return undefined;
  }
  if (isPullRequest) {
    const lines = checkout.changedLines(folder);
    if (lines < SMALL_CHANGE_LINES) {
      return smallChange(lines);
    }
    return undefined;
  }
  if (isSubagent) {
    return WRITE_ONLY;
  }
  return ONE_CHECK;
}

/** Why the call is refused, in words that say what to do instead, or undefined when it may run. */
function refusalOf({ command, cwd, isSubagent }: Call, checkout: Checkout): string | undefined {
  if (ASKED.test(` ${command}`)) {
    return undefined;
  }
  for (const step of stepsOf(command, cwd)) {
    const refusal = stepRefusalOf(step, isSubagent, checkout);
    if (refusal !== undefined) {
      return refusal;
    }
  }
  return undefined;
}

function printed(folder: string, ...args: readonly string[]): string {
  return new TextDecoder().decode(programRun(["git", "-C", folder, ...args], { cwd: "/", env: Bun.env }).out);
}

const gitCheckout: Checkout = {
  isOurs: (folder: string): boolean =>
    printed(folder, "show", "HEAD:package.json").includes(`"${WORKSPACE}"`),
  changedLines: (folder: string): number =>
    printed(folder, "diff", "--numstat", "origin/main...HEAD")
      .split("\n")
      .flatMap((line) => line.split("\t").slice(0, 2))
      .reduce((sum, count) => sum + (Number.parseInt(count, 10) || 0), 0),
};

/** The hook's input, as Claude Code writes it on the standard input. Only a subagent's call has an `agent_id`. */
type HookInput = { readonly cwd: string } & Readonly<Partial<Record<"agent_id", string>>> &
  Readonly<Record<"tool_input", { readonly command: string }>>;

if (Bun.main === import.meta.path) {
  const input: HookInput = await Bun.stdin.json();
  const reason = refusalOf(
    { command: input.tool_input.command, cwd: input.cwd, isSubagent: input.agent_id !== undefined },
    gitCheckout,
  );
  if (reason !== undefined) {
    console.log(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: reason,
        },
      }),
    );
  }
}

export { type Checkout, refusalOf };
