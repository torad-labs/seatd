import { absolutePathOf } from "../acp/acp-skill-roots.policy.ts";
import {
  makeFolderSync,
  makePrivateFolderSync,
  removeFolderSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { ownSelfCommand } from "../adapters/host-files/pipe-self.adapter.ts";
import { writePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import { hostLinuxPid } from "../composition/platform.ts";
import { runChild } from "./check-child.adapter.ts";
import type { AgentCheck } from "./check-data.types.ts";
import { type Ended, enderOf, type StopSignals } from "./check-end.adapter.ts";
import { type CheckEnv, variableOf } from "./check-env.policy.ts";
import { agentFileOn, appendRecord, thisBuild } from "./check-host.adapter.ts";
import { KEPT_RUNS_FILE, keptRunsText } from "./check-kept.policy.ts";
import { verdictOf } from "./check-measure.policy.ts";
import { scenariosAsked } from "./check-questions.policy.ts";
import type { CheckOutcome, CheckRecord, CheckTrigger, ConversationMark } from "./check-record.types.ts";
import type { ReportFacts } from "./check-report.policy.ts";
import type { QuestionId, QuestionResult } from "./check-result.types.ts";
import { type RunResult, runScenarios } from "./check-run.service.ts";
import { type RunningSession, startSession } from "./check-session.adapter.ts";
import { sweepGoneRuns } from "./check-sweep.adapter.ts";

/*
 * One check run, from its folder to its record: a private folder of the run's own (or the one `--keep` names),
 * the translator started from this build with the real agent recorded behind it, every scenario played (or, for a
 * run asked for some questions by name, only theirs, and the record then says which, so it is never taken for the
 * build's check), every process it started ended, its folder removed unless kept, the agent asked with its own
 * delete command to delete the conversation the run created (the check never writes the agent's store), and the
 * outcome appended to the records under the seatd root, naming that conversation. Whatever fails part way, and a
 * Ctrl-C or SIGTERM to the check, still ends what it started and writes the record (`check-end.adapter.ts`).
 */

const RUN_ID_LENGTH = 8;
const VERSION = /^\d+\.\d+\S*/u;

interface OneRun {
  readonly check: AgentCheck;
  readonly root: string;
  /** The environment every process of the run starts from (`check-env.policy.ts`). */
  readonly env: CheckEnv;
  readonly keep: string | undefined;
  readonly trigger: CheckTrigger;
  /** The questions to ask and no other; undefined asks every one. */
  readonly only: readonly QuestionId[] | undefined;
}

function outcomeOf(result: RunResult): CheckOutcome {
  if (result.notRun !== undefined) {
    return "notRun";
  }
  return verdictOf(result.questions.map((question) => question.verdict));
}

async function folderFor(run: OneRun, runId: string): Promise<string> {
  if (run.keep === undefined) {
    const parent = variableOf(run.env, "TMPDIR") ?? "/tmp";
    await sweepGoneRuns(parent);
    return makePrivateFolderSync(parent, "seatd-check-");
  }
  // The run's processes start in another folder, where a relative one would name another place.
  const kept = absolutePathOf(run.keep, process.cwd());
  const folder = `${kept}/${run.check.harness}-${new Date().toISOString().replaceAll(":", "-")}-${runId}`;
  makeFolderSync(folder);
  return folder;
}

function recordOf(
  run: OneRun,
  input: {
    readonly result: RunResult;
    readonly version: string | undefined;
    readonly at: Date;
    readonly conversation: ConversationMark | undefined;
  },
): CheckRecord {
  return {
    harness: run.check.harness,
    agent: {
      name: run.check.agent,
      version: input.version,
      file: agentFileOn(run.check.agent, variableOf(run.env, "PATH")),
    },
    build: thisBuild(),
    checkedAt: input.at.toISOString(),
    trigger: run.trigger,
    outcome: outcomeOf(input.result),
    reason: input.result.notRun,
    questions: input.result.questions.map((question: QuestionResult) => ({
      id: question.id,
      verdict: question.verdict,
    })),
    only: run.only,
    conversation: input.conversation,
  };
}

const NOT_BEGUN: RunResult = { questions: [], notRun: "the run ended before it began", runs: [] };
const INTERRUPTED: RunResult = { questions: [], notRun: "a stop signal ended the run", runs: [] };

/** What a run's record is written from, besides how it ended. */
interface RecordInput {
  readonly folder: string;
  readonly session: Pick<RunningSession, "conversation">;
  /** What the agent says its version is. */
  readonly version: string | undefined;
  readonly at: Date;
}

/** What a run that a stop signal ended before its session started knows of the agent: nothing. */
const NO_SESSION: RecordInput["session"] = { conversation: () => undefined };
const NOTHING_ENDED: Ended = { left: [], conversation: undefined };

/** Writes the run's kept runs and its record, and answers what the report says. */
function recordRun(
  run: OneRun,
  input: RecordInput & {
    readonly result: RunResult;
    readonly ended: Ended;
    readonly isInterrupted: boolean;
  },
): ReportFacts {
  const { result, ended, session } = input;
  const record = recordOf(run, {
    result,
    version: input.version,
    at: input.at,
    conversation: ended.conversation,
  });
  const recordFile = appendRecord(run.root, record);
  let kept: string | undefined;
  if (run.keep !== undefined) {
    kept = input.folder;
    const runs = keptRunsText({ harness: run.check.harness, runs: result.runs });
    writePrivateFileSync(`${input.folder}/${KEPT_RUNS_FILE}`, new TextEncoder().encode(runs));
  }
  return {
    record,
    conversation: session.conversation(),
    questions: result.questions,
    left: ended.left,
    recordFile,
    kept,
    isInterrupted: input.isInterrupted,
  };
}

/** What the agent answers `--version` with, asked until the run's first stop signal. */
async function versionOf(
  run: OneRun,
  input: { readonly realAgent: string; readonly signals: StopSignals },
): Promise<string | undefined> {
  const stop = new AbortController();
  const abort = (): void => stop.abort();
  input.signals.first.then(abort, abort);
  const end = await runChild([input.realAgent, "--version"], {
    env: run.env,
    limitMs: run.check.times.startMs,
    stop: stop.signal,
  });
  return VERSION.exec(end.said)?.[0];
}

/**
 * Runs one agent check whose agent is at `realAgent`, and answers what the report says of it. `signals` were taken
 * before the run's lock, so a stop signal at any moment the lock is held ends the run through this same path
 * (`check-end.adapter.ts`): one that came before the session starts ends it before anything starts, the first
 * stops waiting on the scenarios, the second on the run's end. Either way the record is written and the run returns,
 * so its caller gives back the lock.
 */
async function runOne(
  run: OneRun,
  input: { readonly realAgent: string; readonly signals: StopSignals },
): Promise<ReportFacts> {
  const { realAgent, signals } = input;
  const runId = crypto.randomUUID().slice(0, RUN_ID_LENGTH);
  const at = new Date();
  const folder = await folderFor(run, runId);
  let version: string | undefined;
  if (!signals.isStopped()) {
    version = await versionOf(run, input);
  }
  if (signals.isStopped()) {
    if (run.keep === undefined) {
      removeFolderSync(folder);
    }
    return recordRun(run, {
      folder,
      session: NO_SESSION,
      version,
      at,
      result: INTERRUPTED,
      ended: NOTHING_ENDED,
      isInterrupted: true,
    });
  }
  const session = startSession({
    self: ownSelfCommand(hostLinuxPid()),
    check: run.check,
    folder,
    env: run.env,
    realAgent,
  });
  const ender = enderOf({
    check: run.check,
    env: run.env,
    isKept: run.keep !== undefined,
    folder,
    session,
    agent: realAgent,
  });
  const result = await Promise.race([
    runScenarios(session, {
      check: run.check,
      names: scenariosAsked(run.only),
      runId: `sc-${runId}`,
      newId: () => crypto.randomUUID(),
    }).catch((error: unknown): RunResult => ({ ...NOT_BEGUN, notRun: `the run failed: ${String(error)}` })),
    signals.first.then((): RunResult => INTERRUPTED),
  ]);
  const ended = await Promise.race([ender.end(), signals.second.then((): Ended => ender.force())]);
  return recordRun(run, { folder, session, version, at, result, ended, isInterrupted: signals.isStopped() });
}

export type { OneRun };
export { runOne };
