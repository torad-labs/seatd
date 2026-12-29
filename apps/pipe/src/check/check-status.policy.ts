import { shortCommit } from "@seatd/protocol/build-identity";
import { isFullCheck, isSameBuild, isSameFile } from "./check-record.policy.ts";
import type { BuildMark, CheckRecord, FileMark } from "./check-record.types.ts";

/*
 * What `seatd doctor` says of each agent check (`seatd-pipe --check --status`): whether the agent as installed now
 * passed on this seatd build, and when; or failed, naming the questions; or was never checked on this build; or has
 * changed since it was. And whether running pipe sessions run the build installed, or one replaced on disk since they
 * started, which they keep until they restart. Every line says only what a record or a file shows. Only a run of
 * every question is a check of the build: one asked for some questions by name is named beside the line, never
 * counted as it.
 */

type StatusLevel = "ok" | "warn";

interface StatusLine {
  readonly name: "agent-check" | "pipe-builds" | "check-data";
  readonly status: StatusLevel;
  readonly detail: string;
  readonly remediation: string | undefined;
}

/**
 * A running `seatd-pipe`, and the path of the file it runs as the system shows it (Linux's `/proc/<pid>/exe`): the
 * path, with " (deleted)" after it once that file was removed or replaced on disk; undefined where it cannot be read,
 * as for another user's process.
 */
interface RunningPipe {
  readonly pid: number;
  readonly exe: string | undefined;
}

/** The errors log of a check a session started, and when it last changed, in milliseconds since the epoch. */
interface ErrorsLog {
  readonly file: string;
  readonly changedMs: number;
}

/** What Linux puts after the path of a running program whose file was removed or replaced since it started. */
const DELETED_SUFFIX = " (deleted)";
const PIPE_NAME = "seatd-pipe";
const MULTICALL_NAME = "seatd";
const MULTICALL_APPLET = "pipe";
const PROC_EXE_PATTERN = /^\/proc\/\d+\/exe$/u;

function baseNameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function isPipeBinaryName(name: string, applet: string | undefined): boolean {
  return name === PIPE_NAME || (name === MULTICALL_NAME && applet === MULTICALL_APPLET);
}

/**
 * Whether a `/proc/<pid>/cmdline` can be a `seatd-pipe` process and merits reading `/proc/<pid>/exe`: either
 * `argv[0]` names `seatd-pipe` / `seatd pipe` directly, or it was launched through `/proc/<pid>/exe`.
 */
function isPipeCandidate(cmdline: string): boolean {
  const [program, applet] = cmdline.split("\0");
  return (
    program !== undefined && (isPipeBinaryName(baseNameOf(program), applet) || PROC_EXE_PATTERN.test(program))
  );
}

/**
 * Whether a Linux process described by `/proc/<pid>/cmdline` and (when readable) `/proc/<pid>/exe` is a running
 * `seatd-pipe`. Processes started through `/proc/<parentPid>/exe` carry argv[0] basename `"exe"`, so they are
 * recognized from their resolved `exe` target (with `" (deleted)"` stripped) rather than guessing when `exe` is
 * unreadable or points to an unrelated binary.
 */
function isPipeCommand(cmdline: string, exe?: string | undefined): boolean {
  const [program, applet] = cmdline.split("\0");
  if (program === undefined) {
    return false;
  }
  if (isPipeBinaryName(baseNameOf(program), applet)) {
    return true;
  }
  if (exe !== undefined && PROC_EXE_PATTERN.test(program)) {
    let target = exe;
    if (target.endsWith(DELETED_SUFFIX)) {
      target = target.slice(0, -DELETED_SUFFIX.length);
    }
    return isPipeBinaryName(baseNameOf(target), applet);
  }
  return false;
}

const DATE_LENGTH = 10;

function dayOf(checkedAt: string): string {
  return checkedAt.slice(0, DATE_LENGTH);
}

function buildName(build: BuildMark): string {
  let commit = "no commit";
  if (build.commit !== undefined) {
    commit = shortCommit(build.commit);
  }
  if (build.file === undefined) {
    return `seatd-pipe ${build.version} from source (${commit})`;
  }
  return `seatd-pipe ${build.version} (${commit})`;
}

function checkCommand(harness: string): string {
  return `run \`seatd-pipe --check ${harness}\` (about eighteen minutes, one agent conversation)`;
}

function agentName(record: CheckRecord): string {
  return `${record.agent.name} ${record.agent.version ?? "(version not reported)"}`;
}

/** The questions of a run that did not apply to the agent, so a pass is not taken for theirs. */
function notApplied(record: CheckRecord): string {
  const ids = record.questions.filter(({ verdict }) => verdict === "notApplicable").map(({ id }) => id);
  if (ids.length === 0) {
    return "";
  }
  return `; ${ids.join(", ")} did not apply`;
}

function outcomeLine(record: CheckRecord): StatusLine {
  const on = `on this build on ${dayOf(record.checkedAt)}`;
  if (record.outcome === "passed") {
    return {
      name: "agent-check",
      status: "ok",
      detail: `${agentName(record)} passed ${on}${notApplied(record)}`,
      remediation: undefined,
    };
  }
  if (record.outcome === "notRun") {
    const detail = `${record.agent.name} could not be run ${on}: ${record.reason ?? "no reason recorded"}`;
    return { name: "agent-check", status: "warn", detail, remediation: checkCommand(record.harness) };
  }
  const named = record.questions
    .filter((question) => question.verdict === record.outcome)
    .map((question) => question.id);
  let said = "could not answer";
  if (record.outcome === "failed") {
    said = "failed";
  }
  return {
    name: "agent-check",
    status: "warn",
    detail: `${agentName(record)} ${said} ${named.join(", ")} ${on}${notApplied(record)}`,
    remediation: `${checkCommand(record.harness)} to see what each message waited behind`,
  };
}

/** The facts one agent check's line is read from. */
interface CheckFacts {
  readonly harness: string;
  readonly agent: string;
  readonly records: readonly CheckRecord[];
  readonly build: BuildMark;
  readonly agentFile: FileMark | undefined;
  /** The errors log of a check a session started, when it holds anything. */
  readonly errors: ErrorsLog | undefined;
}

/** The line its records give, against this build and the agent installed now. */
function recordedLine(input: CheckFacts): StatusLine {
  if (input.agentFile === undefined) {
    return {
      name: "agent-check",
      status: "ok",
      detail: `${input.agent} is not installed here, so there are no ${input.harness} sessions to check`,
      remediation: undefined,
    };
  }
  const onBuild = input.records.filter(
    (record) => isFullCheck(record) && isSameBuild(record.build, input.build),
  );
  const latest = onBuild.at(-1);
  if (latest === undefined) {
    return {
      name: "agent-check",
      status: "warn",
      detail: `${input.agent} has never been checked on this build, ${buildName(input.build)}`,
      remediation: checkCommand(input.harness),
    };
  }
  const forAgent = onBuild.filter((record) => isSameFile(record.agent.file, input.agentFile)).at(-1);
  if (forAgent === undefined) {
    return {
      name: "agent-check",
      status: "warn",
      detail: `${input.agent} changed since it was checked on this build (${agentName(latest)} on ${dayOf(latest.checkedAt)}); the installed one was never checked`,
      remediation: checkCommand(input.harness),
    };
  }
  return outcomeLine(forAgent);
}

/**
 * The latest run on this build, when it asked only the questions named to it: said beside the line, so a pass of
 * those is not read as the build's.
 */
function partialClause(input: CheckFacts): string {
  const latest = input.records.findLast((record) => isSameBuild(record.build, input.build));
  if (input.agentFile === undefined || latest?.only === undefined) {
    return "";
  }
  const asked = `${latest.only.join(", ")} (${latest.outcome})`;
  return `; a run on ${dayOf(latest.checkedAt)} asked only ${asked}, which is no check of the build`;
}

/**
 * The line for one agent check, from its records, this build, and the agent's file as installed now. A check a
 * session started runs unseen, so when it wrote errors (something it owns it could not finish, such as asking the
 * agent to delete its conversation) the line names the file, whatever the outcome; only while the file changed after
 * the latest run of that check began, so one old error is not shown on every doctor run for good.
 */
function agentCheckLine(input: CheckFacts): StatusLine {
  const recorded = recordedLine(input);
  const line = { ...recorded, detail: `${recorded.detail}${partialClause(input)}` };
  const { errors } = input;
  const latest = input.records.at(-1);
  if (errors === undefined || (latest !== undefined && errors.changedMs <= Date.parse(latest.checkedAt))) {
    return line;
  }
  return { ...line, detail: `${line.detail}; a check a session started wrote errors to ${errors.file}` };
}

/** The running pipes' pids, by what is known of each against the installed file's path. */
interface SortedPipes {
  readonly current: number[];
  readonly replaced: number[];
  readonly elsewhere: number[];
  readonly unknown: number[];
}

function sortedPipes(installed: string, running: readonly RunningPipe[]): SortedPipes {
  const sorted: SortedPipes = { current: [], replaced: [], elsewhere: [], unknown: [] };
  for (const pipe of running) {
    if (pipe.exe === undefined) {
      sorted.unknown.push(pipe.pid);
    } else if (pipe.exe === installed) {
      sorted.current.push(pipe.pid);
    } else if (pipe.exe === `${installed}${DELETED_SUFFIX}`) {
      sorted.replaced.push(pipe.pid);
    } else {
      sorted.elsewhere.push(pipe.pid);
    }
  }
  return sorted;
}

/** What is known of the running pipes, one clause for each kind there is. */
function knownClauses(sorted: SortedPipes): readonly string[] {
  const clauses: readonly (readonly [readonly number[], string])[] = [
    [sorted.current, "run the installed build"],
    [sorted.elsewhere, "run a seatd-pipe installed at another path"],
    [sorted.unknown, "cannot be read here (another user's)"],
  ];
  return clauses
    .filter(([pids]) => pids.length > 0)
    .map(([pids, words]) => `${String(pids.length)} ${words}`);
}

/** Whether running pipe sessions run the installed build; what cannot be read is said, never guessed. */
function pipeBuildsLine(input: {
  readonly installed: string | undefined;
  readonly running: readonly RunningPipe[] | undefined;
}): StatusLine {
  if (input.installed === undefined) {
    const detail = "this seatd-pipe runs from source, so no running session can be compared with an install";
    return { name: "pipe-builds", status: "ok", detail, remediation: undefined };
  }
  if (input.running === undefined) {
    const detail = "which build each running pipe session runs cannot be read on this system";
    return { name: "pipe-builds", status: "ok", detail, remediation: undefined };
  }
  const sorted = sortedPipes(input.installed, input.running);
  const known = knownClauses(sorted);
  const { replaced } = sorted;
  if (input.running.length === 0) {
    return {
      name: "pipe-builds",
      status: "ok",
      detail: "no other seatd-pipe is running",
      remediation: undefined,
    };
  }
  if (replaced.length === 0) {
    const detail = `${String(input.running.length)} running seatd-pipe process(es): ${known.join("; ")}`;
    return { name: "pipe-builds", status: "ok", detail, remediation: undefined };
  }
  return {
    name: "pipe-builds",
    status: "warn",
    detail: [
      `${String(replaced.length)} running seatd-pipe process(es) run the installed file as it was before it was replaced on disk (pids ${replaced.join(", ")})`,
      ...known,
    ].join("; "),
    remediation:
      "a session keeps the build it started with: start those sessions again to use the installed build",
  };
}

/**
 * What is wrong with the agent check data, said where a person looks: a check whose data does not read is not run,
 * by a person or a trigger, so without this line it would vanish from doctor and stop without a word.
 */
function checkDataLines(problems: readonly string[], profilesFile: string): readonly StatusLine[] {
  if (problems.length === 0) {
    return [];
  }
  let counted = `${String(problems.length)} problems`;
  if (problems.length === 1) {
    counted = "1 problem";
  }
  return [
    {
      name: "check-data",
      status: "warn",
      detail: `the agent check data has ${counted}, so a check it names is not run: ${problems.join("; ")}`,
      remediation: `correct pipeHarnessMap.harnesses.<id>.check in ${profilesFile}, or remove it to use the built-in check`,
    },
  ];
}

export type { ErrorsLog, RunningPipe, StatusLine };
export { agentCheckLine, checkDataLines, isPipeCandidate, isPipeCommand, pipeBuildsLine };
