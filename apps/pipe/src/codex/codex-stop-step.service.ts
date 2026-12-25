import type { JsonRecord } from "../acp/acp.types.ts";
import { controlError, controlOk } from "../acp/acp-control-frames.policy.ts";
import { describeError } from "../acp/acp-error.policy.ts";
import type { CodexLineState, CodexState, LiveCodex } from "./codex.types.ts";
import { putToPerson, withdrawQuestion } from "./codex-asks.service.ts";
import { stopAgentTurn, stopRunningTurn } from "./codex-interrupt.service.ts";
import type { LiveLine } from "./codex-live-line.service.ts";
import { isTurnStopChosen, stopTurnAskOf } from "./codex-own-questions.policy.ts";
import type { CodexStep } from "./codex-running.types.ts";

/*
 * Stopping a step that has no terminal of its own (a call to a subagent, a command Codex runs without one). Codex stops
 * it only with the turn it runs in (codex-cli 0.170.0's protocol), and that ends whatever else the turn is doing, so the
 * person is asked first. The turn is the one that runs the step: the session's, or that of the subagent it is a step of.
 */

const NOT_CHOSEN =
  "stop_task: this stops only with the turn it runs in, and the person did not choose to stop that turn";
const OVER = "stop_task: it ended before the person answered whether to stop its turn";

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

/** The turn the subagent `agent` worked in is over, and every step of it. */
function endAgentSteps(state: CodexLineState, live: LiveCodex, agent: string): void {
  for (const [id, step] of [...live.steps]) {
    if (step.agent === agent) {
      endStep(state, live, id);
    }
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

/** The session's own turn is over and told, and every step of it that Codex told no end of, stopped if the turn was. */
function endTurnSteps(live: LiveCodex, isStopped: boolean): void {
  for (const [id, step] of [...live.steps]) {
    if (step.agent === undefined) {
      live.steps.delete(id);
      if (isStopped) {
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
  // Desktop shows the row stopped as soon as Stop is pressed: it still runs.
  live.drawer.relistBackgroundTasks();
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
    return `stop_task: ${why}`;
  }
  step.stopping = undefined;
  if (answer === undefined) {
    return OVER;
  }
  live.drawer.relistBackgroundTasks();
  return NOT_CHOSEN;
}

/**
 * Desktop asks to stop the step `id`, whose row it shows: the person is asked whether to stop its turn, and the stop is
 * answered with what came of it. A stop asked again meanwhile is that stop.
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
    state.deps.writeLine(controlOk(requestId));
    return;
  }
  step.stopping ??= askThenStop(state, live, { id, step });
  step.stopping
    .then((why) => {
      if (why === undefined) {
        state.deps.writeLine(controlOk(requestId));
      } else {
        state.deps.writeLine(controlError(requestId, why));
      }
    })
    .catch((error: unknown) => {
      state.deps.writeLine(controlError(requestId, `stop_task: ${describeError(error)}`));
    });
}

export { endAgentSteps, endStep, endTurnSteps, noteStepStarted, stopStep };
