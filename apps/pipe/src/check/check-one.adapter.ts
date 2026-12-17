import {
  makeFolderSync,
  makePrivateFolderSync,
  removeFolderSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { ownSelfCommand } from "../adapters/host-files/pipe-self.adapter.ts";
import { writePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import { heldBackBy } from "./check-conversation.policy.ts";
import { SCENARIO_NAMES } from "./check-data.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import { forgetConversation } from "./check-forget.adapter.ts";
import { agentFileOn, appendRecord, thisBuild } from "./check-host.adapter.ts";
import { KEPT_RUNS_FILE, keptRunsText } from "./check-kept.policy.ts";
import { verdictOf } from "./check-measure.policy.ts";
import type { ProcessRow } from "./check-processes.policy.ts";
import type { CheckOutcome, CheckRecord, CheckTrigger, ConversationMark } from "./check-record.types.ts";
import type { ReportFacts } from "./check-report.policy.ts";
import type { QuestionResult } from "./check-result.types.ts";
import { type RunResult, runScenarios } from "./check-run.service.ts";
import { type RunningSession, startSession } from "./check-session.adapter.ts";

/*
 * One check run, from its folder to its record: a private folder of the run's own (or the one `--keep` names),
 * the translator started from this build with the real agent recorded behind it, every scenario played, every
 * process it started ended, its folder removed unless kept, the agent asked with its own delete command to delete
 * the conversation the run created (the check never writes the agent's store), and the outcome appended to the
 * records under the seatd root, naming that conversation. Whatever fails part way, and a Ctrl-C or SIGTERM to the
 * check, still ends what it started.
 */

const RUN_ID_LENGTH = 8;
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const INTERRUPTED_EXIT = 130;

interface OneRun {
  readonly check: AgentCheck;
  readonly root: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly keep: string | undefined;
  readonly trigger: CheckTrigger;
}

function outcomeOf(result: RunResult): CheckOutcome {
  if (result.notRun !== undefined) {
    return "notRun";
  }
  return verdictOf(result.questions.map((question) => question.verdict));
}

function folderFor(run: OneRun, runId: string): string {
  if (run.keep === undefined) {
    return makePrivateFolderSync(run.env.TMPDIR ?? "/tmp", "seatd-check-");
  }
  const folder = `${run.keep}/${run.check.harness}-${new Date().toISOString().replaceAll(":", "-")}-${runId}`;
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
      file: agentFileOn(run.check.agent, run.env.PATH),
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
    conversation: input.conversation,
  };
}

/** Ends the session once, whoever asks first: the run's own end, or a signal to the check. */
function closerOf(session: RunningSession): () => Promise<readonly ProcessRow[]> {
  let closing: Promise<readonly ProcessRow[]> | undefined;
  return (): Promise<readonly ProcessRow[]> => {
    closing ??= session.close();
    return closing;
  };
}

/**
 * What a run leaves once it ended: its folder is removed unless kept, and the agent is asked to delete the
 * conversation the run created, by the id the agent gave its own `session/new`, unless the run is kept or a process
 * of it outlived its end (`left`). Answers that conversation, whether the agent removed it, and why not.
 */
async function forgetOnce(
  run: OneRun,
  input: {
    readonly folder: string;
    readonly session: RunningSession;
    readonly agent: string;
    readonly left: readonly ProcessRow[];
  },
): Promise<ConversationMark | undefined> {
  if (run.keep === undefined) {
    removeFolderSync(input.folder);
  }
  const id = input.session.conversation();
  if (id === undefined) {
    return undefined;
  }
  const held = heldBackBy({
    isKept: run.keep !== undefined,
    left: input.left.length,
    agent: run.check.agent,
  });
  if (held !== undefined) {
    return { id, isRemoved: false, reason: held };
  }
  const reason = await forgetConversation(run.check, { agent: input.agent, id, env: run.env });
  return { id, isRemoved: reason === undefined, reason };
}

/** Forgets once, whoever asks first: the run's own end, or a signal to the check, however many arrive. */
function forgetterOf(
  run: OneRun,
  input: { readonly folder: string; readonly session: RunningSession; readonly agent: string },
): (left: readonly ProcessRow[]) => Promise<ConversationMark | undefined> {
  let forgetting: Promise<ConversationMark | undefined> | undefined;
  return (left: readonly ProcessRow[]): Promise<ConversationMark | undefined> => {
    forgetting ??= forgetOnce(run, { ...input, left });
    return forgetting;
  };
}

function onStopSignals(
  close: () => Promise<readonly ProcessRow[]>,
  forget: (left: readonly ProcessRow[]) => Promise<unknown>,
): () => void {
  const handler = (): void => {
    close()
      .then(forget)
      .then(
        () => {
          process.exit(INTERRUPTED_EXIT);
        },
        (error: unknown) => {
          process.stderr.write(`seatd-pipe --check: ending the run: ${String(error)}\n`);
          process.exit(INTERRUPTED_EXIT);
        },
      );
  };
  for (const name of STOP_SIGNALS) {
    process.on(name, handler);
  }
  return (): void => {
    for (const name of STOP_SIGNALS) {
      process.off(name, handler);
    }
  };
}

/** Runs one agent check whose agent is at `realAgent`, and answers what the report says of it. */
async function runOne(run: OneRun, realAgent: string): Promise<ReportFacts> {
  const runId = crypto.randomUUID().slice(0, RUN_ID_LENGTH);
  const folder = folderFor(run, runId);
  const at = new Date();
  const session = startSession({
    self: ownSelfCommand(undefined),
    check: run.check,
    folder,
    env: run.env,
    realAgent,
  });
  const close = closerOf(session);
  const forget = forgetterOf(run, { folder, session, agent: realAgent });
  const release = onStopSignals(close, forget);
  let result: RunResult = { questions: [], notRun: "the run ended before it began", runs: [] };
  let left: readonly ProcessRow[] = [];
  let conversation: ConversationMark | undefined;
  try {
    result = await runScenarios(session, {
      check: run.check,
      names: SCENARIO_NAMES,
      runId: `sc-${runId}`,
      newId: () => crypto.randomUUID(),
    });
  } finally {
    left = await close();
    try {
      conversation = await forget(left);
    } finally {
      release();
    }
    if (run.keep !== undefined) {
      const runs = keptRunsText({ harness: run.check.harness, runs: result.runs });
      writePrivateFileSync(`${folder}/${KEPT_RUNS_FILE}`, new TextEncoder().encode(runs));
    }
  }
  const record = recordOf(run, { result, version: session.agentVersion(), at, conversation });
  const recordFile = appendRecord(run.root, record);
  let kept: string | undefined;
  if (run.keep !== undefined) {
    kept = folder;
  }
  return {
    record,
    conversation: session.conversation(),
    questions: result.questions,
    left,
    recordFile,
    kept,
  };
}

export type { OneRun };
export { runOne };
