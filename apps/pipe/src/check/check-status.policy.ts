import { isSameBuild, isSameFile } from "./check-record.policy.ts";
import type { BuildMark, CheckRecord, FileMark } from "./check-record.types.ts";

/*
 * What `seatd doctor` says of each agent check (`seatd-pipe --check --status`): whether the agent as installed now
 * passed on this seatd build, and when; or failed, naming the questions; or was never checked on this build; or has
 * changed since it was. And whether running pipe sessions run the build installed, or one replaced on disk since they
 * started, which they keep until they restart. Every line says only what a record or a file shows.
 */

type StatusLevel = "ok" | "warn";

interface StatusLine {
  readonly name: "agent-check" | "pipe-builds";
  readonly status: StatusLevel;
  readonly detail: string;
  readonly remediation: string | undefined;
}

/** A running `seatd-pipe`, and the file it runs. */
interface RunningPipe {
  readonly pid: number;
  readonly file: FileMark | undefined;
}

const DATE_LENGTH = 10;

function dayOf(checkedAt: string): string {
  return checkedAt.slice(0, DATE_LENGTH);
}

function buildName(build: BuildMark): string {
  const commit = build.commit ?? "no commit";
  if (build.file === undefined) {
    return `seatd-pipe ${build.version} from source (${commit})`;
  }
  return `seatd-pipe ${build.version} (${commit})`;
}

function checkCommand(harness: string): string {
  return `run \`seatd-pipe --check ${harness}\` (about ten minutes, one agent conversation)`;
}

function agentName(record: CheckRecord): string {
  return `${record.agent.name} ${record.agent.version ?? "(version not reported)"}`;
}

function outcomeLine(record: CheckRecord): StatusLine {
  const on = `on this build on ${dayOf(record.checkedAt)}`;
  if (record.outcome === "passed") {
    return {
      name: "agent-check",
      status: "ok",
      detail: `${agentName(record)} passed ${on}`,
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
    detail: `${agentName(record)} ${said} ${named.join(", ")} ${on}`,
    remediation: `${checkCommand(record.harness)} to see what each message waited behind`,
  };
}

/** The line for one agent check, from its records, this build, and the agent's file as installed now. */
function agentCheckLine(input: {
  readonly harness: string;
  readonly agent: string;
  readonly records: readonly CheckRecord[];
  readonly build: BuildMark;
  readonly agentFile: FileMark | undefined;
}): StatusLine {
  if (input.agentFile === undefined) {
    return {
      name: "agent-check",
      status: "warn",
      detail: `${input.agent} is not on PATH here, so ${input.harness} sessions cannot run or be checked`,
      remediation: `install ${input.agent} where seatd-pipe finds it on PATH, or leave this if no session runs on it`,
    };
  }
  const onBuild = input.records.filter((record) => isSameBuild(record.build, input.build));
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

/** Whether running pipe sessions run the installed build; undefined pids or files are said, never guessed. */
function pipeBuildsLine(input: {
  readonly installed: FileMark | undefined;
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
  const replaced = input.running.filter((pipe) => !isSameFile(pipe.file, input.installed));
  const current = input.running.length - replaced.length;
  if (replaced.length === 0) {
    const detail = `${current} running seatd-pipe process(es), all on the installed build`;
    return { name: "pipe-builds", status: "ok", detail, remediation: undefined };
  }
  const pids = replaced.map((pipe) => pipe.pid).join(", ");
  return {
    name: "pipe-builds",
    status: "warn",
    detail: `${replaced.length} running seatd-pipe process(es) run a build replaced on disk since they started, not the installed one (pids ${pids}); ${current} run the installed build`,
    remediation:
      "a session keeps the build it started with: start those sessions again to use the installed build",
  };
}

export type { RunningPipe, StatusLine };
export { agentCheckLine, pipeBuildsLine };
