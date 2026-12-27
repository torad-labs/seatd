import { resolveRuntimeRoot } from "@seatd/client/root-finder";
import { answerKeptRun } from "./check-answer.adapter.ts";
import { type CheckArgs, parseCheckArgs } from "./check-args.policy.ts";
import type { AgentChecks } from "./check-data.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import { type StopSignals, stopSignals } from "./check-end.adapter.ts";
import { checkEnvOf } from "./check-env.policy.ts";
import {
  agentFileOn,
  installedPath,
  readAttempt,
  readRecords,
  runningPipes,
  thisBuild,
  triggerErrorsIn,
  writeAttempt,
} from "./check-host.adapter.ts";
import { joinFinished, publishReport, sameCheckKey, waitForCheck } from "./check-join.adapter.ts";
import { loadChecks, profilesFileIn, selectedChecks } from "./check-load.adapter.ts";
import { checkOwner, releaseLock, takeLock } from "./check-lock.adapter.ts";
import { verdictOf } from "./check-measure.policy.ts";
import { runOne } from "./check-one.adapter.ts";
import type { CheckOutcome, FileMark } from "./check-record.types.ts";
import { answeredAgainLines, reportJson, reportLines } from "./check-report.policy.ts";
import { agentCheckLine, checkDataLines, pipeBuildsLine, type StatusLine } from "./check-status.policy.ts";
import { dueAt } from "./check-trigger.policy.ts";

/*
 * `seatd-pipe --check`: plays the person's questions against the real agent from this build and reports each
 * (`check-one.adapter.ts`), or, with `--status`, says what the records show for this build without running anything
 * (what `seatd doctor` prints). The checks are the built-in data laid under the root's `harness-profiles.json`.
 * One writer per harness. Concurrent equivalent callers share the completed report, including failures.
 */

const USAGE_EXIT = 2;
const FAILED_EXIT = 1;
const NOT_RUN_EXIT = 3;
/** A run a stop signal ended, as a shell reports a program ended by SIGINT. */
const INTERRUPTED_EXIT = 130;
/** Each outcome's exit: every question passed, one failed or went unanswered, or the check could not run. */
const EXITS: Readonly<Record<CheckOutcome, number>> = {
  passed: 0,
  failed: FAILED_EXIT,
  unanswered: FAILED_EXIT,
  notRun: NOT_RUN_EXIT,
};

function write(line: string): void {
  process.stdout.write(`${line}\n`);
}

function statusLines(input: {
  readonly root: string;
  readonly checks: readonly AgentCheck[];
  readonly problems: readonly string[];
}): readonly StatusLine[] {
  const build = thisBuild();
  const lines = input.checks.map((check) =>
    agentCheckLine({
      harness: check.harness,
      agent: check.agent,
      records: readRecords(input.root, check.harness),
      build,
      agentFile: agentFileOn(check.agent, Bun.env.PATH),
      errors: triggerErrorsIn(input.root, check.harness),
    }),
  );
  return [
    ...checkDataLines(input.problems, profilesFileIn(input.root)),
    ...lines,
    pipeBuildsLine({ installed: installedPath(build), running: runningPipes() }),
  ];
}

function printStatus(lines: readonly StatusLine[], args: CheckArgs): void {
  if (args.isJson) {
    write(
      JSON.stringify({ checks: lines.map((line) => ({ ...line, remediation: line.remediation ?? null })) }),
    );
    return;
  }
  for (const line of lines) {
    write(`${line.status} ${line.name}: ${line.detail}`);
  }
}

/** The exit for one run: it could not run or left something running, a question failed, or every one passed. */
function exitOf(facts: {
  readonly record: { readonly outcome: CheckOutcome };
  readonly left: readonly unknown[];
  readonly isInterrupted: boolean;
}): number {
  if (facts.isInterrupted) {
    return INTERRUPTED_EXIT;
  }
  if (facts.left.length > 0) {
    return EXITS.notRun;
  }
  return EXITS[facts.record.outcome];
}

async function runCheck(
  root: string,
  input: { readonly args: CheckArgs; readonly check: AgentCheck },
): Promise<number> {
  const { args, check } = input;
  const realAgent = Bun.which(check.agent, Object.fromEntries([["PATH", Bun.env.PATH ?? ""]]));
  const agentFile = agentFileOn(check.agent, Bun.env.PATH);
  if (realAgent === null || agentFile === undefined) {
    write(`check ${check.harness}: not run: ${check.agent} is not on PATH`);
    return NOT_RUN_EXIT;
  }
  const records = readRecords(root, check.harness);
  const attempted = readAttempt(root, check.harness);
  const due = dueAt(args.trigger, { check, records, attempted, build: thisBuild(), agentFile });
  if (!due.isDue) {
    write(`check ${check.harness}: not run at ${args.trigger}: ${due.why}`);
    return EXITS.passed;
  }
  // The run's ending owns stop signals before the lock is taken, so no moment holding the lock is left to a
  // signal's default action, which would end the process with the lock still held.
  const signals = stopSignals();
  try {
    return await runLocked(root, { args, check, realAgent, agentFile, signals });
  } finally {
    signals.release();
  }
}

/** Takes the check's lock, runs it and reports, and gives the lock back however the run ends. */
async function runLocked(
  root: string,
  input: {
    readonly args: CheckArgs;
    readonly check: AgentCheck;
    readonly realAgent: string;
    readonly agentFile: FileMark;
    readonly signals: StopSignals;
  },
): Promise<number> {
  const { args, check } = input;
  const me = { pid: process.pid, token: crypto.randomUUID() };
  const identity = sameCheckKey({
    check,
    agentFile: input.agentFile,
    build: thisBuild(),
    trigger: args.trigger,
  });
  let owner = checkOwner(root, check.harness);
  const busy = takeLock(root, { harness: check.harness, me });
  if (busy !== undefined) {
    owner ??= checkOwner(root, check.harness);
    if (!args.isJson) {
      process.stderr.write(`${busy}. Waiting for its result. Ctrl-C cancels the wait.\n`);
    }
    if (!(await waitForCheck(root, { harness: check.harness, me, signals: input.signals }))) {
      return INTERRUPTED_EXIT;
    }
  }
  try {
    if (args.keep === undefined && owner !== undefined) {
      const joined = joinFinished(root, { harness: check.harness, owner, identity, isJson: args.isJson });
      if (joined !== undefined) {
        write(joined.report);
        return joined.exit;
      }
    }
    if (args.trigger !== "command") {
      writeAttempt(root, { harness: check.harness, agentFile: input.agentFile });
    }
    const facts = await runOne(
      { check, root, env: checkEnvOf(Bun.env), keep: args.keep, trigger: args.trigger },
      { realAgent: input.realAgent, signals: input.signals },
    );
    if (args.keep === undefined) {
      publishReport(root, {
        harness: check.harness,
        owner: me.token,
        identity,
        exit: exitOf(facts),
        json: reportJson(facts),
        text: reportLines(facts).join("\n"),
      });
    }
    if (args.isJson) {
      write(reportJson(facts));
    } else {
      reportLines(facts).forEach(write);
    }
    return exitOf(facts);
  } finally {
    releaseLock(root, { harness: check.harness, me });
  }
}

/** Runs the checks one after another; the exit is the worst of theirs. */
async function runChecks(
  root: string,
  input: { readonly args: CheckArgs; readonly checks: readonly AgentCheck[] },
): Promise<number> {
  const [check, ...rest] = input.checks;
  if (check === undefined) {
    return EXITS.passed;
  }
  const code = await runCheck(root, { args: input.args, check });
  if (code === INTERRUPTED_EXIT) {
    return code;
  }
  const after = await runChecks(root, { args: input.args, checks: rest });
  return Math.max(code, after);
}

/** A kept run's questions answered again; the exit is as a run's would be. */
function answerAgain(
  folder: string,
  input: { readonly args: CheckArgs; readonly checks: AgentChecks["checks"] },
): number {
  const answered = answerKeptRun(folder, input.checks);
  if (answered.problem !== undefined) {
    process.stderr.write(`seatd-pipe --check --answer: ${answered.problem}\n`);
    return USAGE_EXIT;
  }
  answeredAgainLines({ folder, questions: answered.questions, isJson: input.args.isJson }).forEach(write);
  const outcome = verdictOf(answered.questions.map((question) => question.verdict));
  return EXITS[outcome];
}

async function runCheckCommand(argv: readonly string[]): Promise<number> {
  const parsed = parseCheckArgs(argv);
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error}\n`);
    return USAGE_EXIT;
  }
  const { args } = parsed;
  const placed = await resolveRuntimeRoot({ rootFlag: args.root, env: Bun.env });
  if (!placed.ok) {
    process.stderr.write(`seatd-pipe --check: no seatd root: ${JSON.stringify(placed.error)}\n`);
    return USAGE_EXIT;
  }
  const loaded = loadChecks(placed.value);
  for (const problem of loaded.problems) {
    process.stderr.write(`seatd-pipe --check: ${problem}\n`);
  }
  if (args.answer !== undefined) {
    return answerAgain(args.answer, { args, checks: loaded.checks });
  }
  const checks = selectedChecks(loaded, args.target);
  if (args.isStatus) {
    printStatus(statusLines({ root: placed.value, checks, problems: loaded.problems }), args);
    return EXITS.passed;
  }
  if (checks.length === 0) {
    process.stderr.write(`seatd-pipe --check: no check named ${args.target ?? "(any)"}\n`);
    return USAGE_EXIT;
  }
  return await runChecks(placed.value, { args, checks });
}

export { runCheckCommand };
