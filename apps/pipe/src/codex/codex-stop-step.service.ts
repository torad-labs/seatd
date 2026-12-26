import type { JsonRecord } from "../acp/acp.types.ts";
import { describeError } from "../acp/acp-error.policy.ts";
import type { CodexLineState, CodexState, LiveCodex } from "./codex.types.ts";
import { putToPerson, withdrawQuestion } from "./codex-asks.service.ts";
import { stopAgentTurn, stopRunningTurn } from "./codex-interrupt.service.ts";
import type { LiveLine } from "./codex-live-line.service.ts";
import { isTurnStopChosen, stopTurnAskOf } from "./codex-own-questions.policy.ts";
import type { CodexStep } from "./codex-running.types.ts";
import { answerCodexStop } from "./codex-stop-answer.service.ts";

/*
 * Stopping a step that has no terminal of its own (a call to a subagent, a command Codex runs without one). Codex stops
 * it only with the turn it runs in (codex-cli 0.170.0's protocol), and that ends whatever else the turn is doing, so the
 * person is asked first. The turn is the one that runs the step: the session's, or that of the subagent it is a step of.
 */

const NOT_CHOSEN =
  "this stops only with the turn it runs in, and the person did not choose to stop that turn";
const ASKING = "the person is asked whether to stop its turn";
const OVER = "it ended before the person answered whether to stop its turn";

function noteStepStarted({ live, agent }: LiveLine, id: string): void {
  live.steps.set(id, { agent, question: undefined, stopping: undefined });
}

/** The step is over, so whether to stop its turn is asked no longer: the turn may have gone on to other work. */
function endStep(state: CodexLineState, live: LiveCodex, id: string): void {
  const step = live.steps.get(id);
  live.steps.delete(id);
  if (step?.question !== undefined) {
    withdrawQuestion(state, step.question);
  }
}

/** The step stopped with its turn: its row ends so, and its call is answered if the session's own turn goes on. */
function drawStopped(live: LiveCodex, id: string): void {
  live.drawer.endStoppedTask(id);
  live.drawer.onUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: id,
    status: "cancelled",
    rawOutput: "Stopped with its turn.",
  });
}

/**
 * A turn is over, that of the subagent `agent` or, with none, the session's own, and with it every step of it that
 * Codex told no end of, stopped if the turn was.
 */
function endTurnSteps(
  state: CodexLineState,
  live: LiveCodex,
  over: { readonly agent: string | undefined; readonly isStopped: boolean },
): void {
  for (const [id, step] of [...live.steps]) {
    if (step.agent === over.agent) {
      endStep(state, live, id);
      if (over.isStopped) {
        drawStopped(live, id);
      }
    }
  }
}

/** Asks the person whether to stop the step's turn, and does what they choose. */
async function askThenStop(
  state: CodexState,
  live: LiveCodex,
  { id, step }: { readonly id: string; readonly step: CodexStep },
): Promise<string | undefined> {
  const { agent } = step;
  const { promise, resolve } = Promise.withResolvers<JsonRecord | undefined>();
  let whose: "turn" | "subagent" = "turn";
  if (agent !== undefined) {
    whose = "subagent";
  }
  step.question = putToPerson(state, live, stopTurnAskOf(whose), {
    request: undefined,
    agent,
    isOfTurn: agent === undefined,
    reply: resolve,
  });
  const answer = await promise;
  if (answer !== undefined && isTurnStopChosen(answer)) {
    if (agent === undefined) {
      stopRunningTurn(state);
      return undefined;
    }
    const why = await stopAgentTurn(state, live, agent);
    if (why === undefined) {
      drawStopped(live, id);
      return undefined;
    }
    live.drawer.relistBackgroundTasks();
    return why;
  }
  step.stopping = undefined;
  if (answer === undefined) {
    return OVER;
  }
  live.drawer.relistBackgroundTasks();
  return NOT_CHOSEN;
}

/**
 * Desktop asks to stop the step `id`, whose row it shows: the person is asked whether to stop its turn. The stop is
 * answered at once and the row listed again, since Desktop waits 20 s for an answer and a person may take longer. What
 * they choose is done then. A stop asked again meanwhile is that stop.
 */
function stopStep(
  state: CodexState,
  live: LiveCodex,
  { requestId, id }: { readonly requestId: string; readonly id: string },
): void {
  const step = live.steps.get(id);
  if (step === undefined) {
    // It had only its turn to run in, and that is over.
    drawStopped(live, id);
    answerCodexStop(state, live, { requestId, why: undefined });
    return;
  }
  if (step.stopping === undefined) {
    step.stopping = askThenStop(state, live, { id, step });
    step.stopping.then(
      (why) => {
        if (why !== undefined) {
          state.deps.log(`seatd-pipe: stop_task: ${why}`);
        }
      },
      (error: unknown) => state.deps.log(`seatd-pipe: stop_task: ${describeError(error)}`),
    );
  }
  answerCodexStop(state, live, { requestId, why: ASKING });
}

export { endStep, endTurnSteps, noteStepStarted, stopStep };
