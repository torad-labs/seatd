import { updateEnvelope } from "./_acp-fake.ts";
import { SERVE } from "./_acp-ownership-agent.ts";
import { adoptAwaited, agentSaid, isClosed } from "./_acp-ownership-agent-ops.ts";
import type { Call, Step } from "./_acp-ownership-model-ops.ts";
import {
  CALL_IDS,
  newestUse,
  openConnection,
  type Run,
  skipped,
  taskOf,
  type Use,
} from "./_acp-ownership-run.ts";
import { awaited } from "./_acp-ownership-waits.ts";
import { OPEN_CALL } from "./_acp-reconnect-scene.ts";
import type { JsonRecord } from "./acp.types.ts";

/*
 * What `agy` answers of a call in a run of the ownership model (`_acp-ownership-model.ts`), and Desktop's next prompt
 * on a connection whose turn has ended. An answer bears the call's id and nothing of which use of the id it is of:
 * the run knows which use `agy` means, and keeps that beside what the translator makes of it.
 */

/** How `agy` answers a use: left running as the task of a step, done, or failed. */
type Outcome = Step | "done" | "failed";

function answerOf(callId: string, as: Outcome): JsonRecord {
  let status = "completed";
  let text = "done";
  if (as === "failed") {
    status = "failed";
    text = "exit status 1";
  } else if (as !== "done") {
    text = `Tool is running as a background task with task id: ${taskOf(as)}\nTask Description: ${SERVE}`;
  }
  return updateEnvelope({
    sessionUpdate: "tool_call_update",
    toolCallId: callId,
    status,
    content: [{ type: "content", content: { type: "text", text } }],
  });
}

/**
 * `agy` names a use's task by the step its launch was announced at, and one call is one command launch. So of the
 * launches under the use's id that are its own or still await a use, the one announced at the named step is its, and
 * any other it was taken to have is another invocation's, awaited again.
 */
function settleLaunch(run: Run, use: Use, step: Step): void {
  const under = run.shells.filter(
    (shell) =>
      shell.connection === use.connection &&
      shell.callId === use.callId &&
      (shell.use === use || shell.isAwaited),
  );
  const named = under.find((shell) => shell.step === step);
  if (named === undefined || named.use === use) {
    return;
  }
  for (const shell of under) {
    if (shell.use === use) {
      shell.use = undefined;
      shell.isAwaited = true;
    }
  }
  named.use = use;
  named.isAwaited = false;
}

/** `agy` answers `use`, and a row first shown meanwhile is that use's. */
async function answered(run: Run, use: Use, as: Outcome): Promise<void> {
  run.attributing = use;
  use.isAnswered = true;
  if (typeof as === "number") {
    use.leftAt = as;
    settleLaunch(run, use, as);
  }
  await agentSaid(run, use.connection, answerOf(use.callId, as));
}

/** `agy` answers the call's newest use, which it has not answered yet. */
async function answerUse(run: Run, call: Call, as: Outcome): Promise<void> {
  const connection = openConnection(run);
  if (connection === undefined) {
    skipped(run, "no connection is open");
    return;
  }
  const use = newestUse(run, connection, CALL_IDS[call]);
  if (use === undefined || use.isAnswered) {
    skipped(run, "the call has no open use");
    return;
  }
  await answered(run, use, as);
}

/**
 * `agy` answers a use of the call that is not its newest: the latest one a turn ended over and left unanswered,
 * while the id's next use is drawn. The answer is that earlier use's, and nothing in it says so.
 */
async function answerPrior(run: Run, call: Call, as: Step | "done"): Promise<void> {
  const connection = openConnection(run);
  const uses = run.uses.filter((use) => use.connection === connection && use.callId === CALL_IDS[call]);
  const prior = uses.findLast((use) => use !== uses.at(-1) && !use.isAnswered);
  if (connection === undefined || prior === undefined) {
    skipped(run, "the call has no earlier use left unanswered on an open connection");
    return;
  }
  await answered(run, prior, as);
}

/** Something `agy` says that the translator draws nothing of: once it is taken in, so is all `agy` said before it. */
const HEARD: JsonRecord = updateEnvelope({ sessionUpdate: "fixture_heard" });

/**
 * Desktop's next prompt on the open connection, once its turn has ended. `agy` leaves it open on call `b`, as it does
 * every prompt: the id's next use, whose row is waited for until the translator has taken that draw in.
 */
async function nextPrompt(run: Run): Promise<void> {
  const connection = openConnection(run);
  if (connection === undefined || connection.isTurnOpen) {
    skipped(run, "no connection is open with its turn over");
    return;
  }
  const { desk } = connection;
  const taken = await run.stage.prompts();
  const cannot = async (): Promise<boolean> => desk.desk.isOver() || (await isClosed(connection));
  desk.desk.say("next");
  const what = "Desktop's next prompt to reach the agent";
  if (!(await awaited(run, { what, has: async () => (await run.stage.prompts()) > taken, cannot }))) {
    skipped(run, "the prompt never reached the agent");
    return;
  }
  connection.isTurnOpen = true;
  const drawn = { callId: OPEN_CALL, connection, isAnswered: false, isCutOff: false, leftAt: undefined };
  const use: Use = { n: run.uses.length, ...drawn };
  run.uses.push(use);
  adoptAwaited(run, use);
  run.attributing = use;
  await agentSaid(run, connection, HEARD);
}

export type { Outcome };
export { answerPrior, answerUse, nextPrompt };
