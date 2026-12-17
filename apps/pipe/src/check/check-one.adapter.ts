import { removeConversationRowsSync } from "../adapters/agy-state/agy-conversation-rows.sqlite.ts";
import {
  makeFolderSync,
  makePrivateFolderSync,
  removeFolderSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { ownSelfCommand } from "../adapters/host-files/pipe-self.adapter.ts";
import { writePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import { conversationDatabaseOf, conversationPathsOf, isPlainId } from "./check-conversation.policy.ts";
import { SCENARIO_NAMES } from "./check-data.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import { agentFileOn, appendRecord, thisBuild } from "./check-host.adapter.ts";
import { KEPT_RUNS_FILE, keptRunsText } from "./check-kept.policy.ts";
import { verdictOf } from "./check-measure.policy.ts";
import type { ProcessRow } from "./check-processes.policy.ts";
import type { CheckOutcome, CheckRecord, CheckTrigger } from "./check-record.types.ts";
import type { ReportFacts } from "./check-report.policy.ts";
import type { QuestionResult } from "./check-result.types.ts";
import { type RunResult, runScenarios } from "./check-run.service.ts";
import { type RunningSession, startSession } from "./check-session.adapter.ts";

/*
 * One check run, from its folder to its record: a private folder of the run's own (or the one `--keep` names),
 * the translator started from this build with the real agent recorded behind it, every scenario played, every
 * process it started ended, its folder and the agent conversation it created removed unless kept, and the outcome
 * appended to the records under the seatd root. Whatever fails part way, and a Ctrl-C or SIGTERM to the check, still ends what it started.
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
  input: { readonly result: RunResult; readonly version: string | undefined; readonly at: Date },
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

/** Removes the agent's conversation `id`: its files, and its rows in the agent's own index of conversations. */
function forgetConversation(check: AgentCheck, input: { readonly id: string; readonly home: string }): void {
  for (const path of conversationPathsOf(check.conversationFiles, input)) {
    removeFolderSync(path);
  }
  const rows = check.conversationRows;
  if (rows === undefined || !isPlainId(input.id)) {
    return;
  }
  const database = conversationDatabaseOf(rows, input.home);
  if (database === undefined) {
    return;
  }
  try {
    removeConversationRowsSync(database, { id: input.id, keys: rows.keys });
  } catch (error: unknown) {
    process.stderr.write(
      `seatd-pipe --check: removing the run's conversation from ${database}: ${String(error)}\n`,
    );
  }
}

/**
 * What a run that is not kept leaves behind once it ended: its folder, and the agent conversation it created, by the
 * id the agent gave its own `session/new` (`check-conversation.policy.ts`). A kept run keeps both.
 */
function forgetterOf(
  run: OneRun,
  input: { readonly folder: string; readonly session: RunningSession },
): () => void {
  return (): void => {
    if (run.keep !== undefined) {
      return;
    }
    removeFolderSync(input.folder);
    const id = input.session.conversation();
    if (id !== undefined) {
      forgetConversation(run.check, { id, home: run.env.HOME ?? "" });
    }
  };
}

function onStopSignals(close: () => Promise<unknown>, forget: () => void): () => void {
  const handler = (): void => {
    close().then(
      () => {
        forget();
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
  const forget = forgetterOf(run, { folder, session });
  const release = onStopSignals(close, forget);
  let result: RunResult = { questions: [], notRun: "the run ended before it began", runs: [] };
  let left: readonly ProcessRow[] = [];
  try {
    result = await runScenarios(session, {
      check: run.check,
      names: SCENARIO_NAMES,
      runId: `sc-${runId}`,
      newId: () => crypto.randomUUID(),
    });
  } finally {
    left = await close();
    release();
    forget();
    if (run.keep !== undefined) {
      const runs = keptRunsText({ harness: run.check.harness, runs: result.runs });
      writePrivateFileSync(`${folder}/${KEPT_RUNS_FILE}`, new TextEncoder().encode(runs));
    }
  }
  const record = recordOf(run, { result, version: session.agentVersion(), at });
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
