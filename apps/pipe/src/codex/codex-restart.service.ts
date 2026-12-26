import type { JsonRecord } from "../acp/acp.types.ts";
import { controlError, controlOk } from "../acp/acp-control-frames.policy.ts";
import type { CodexAsked, CodexState } from "./codex.types.ts";
import { putToPerson, withdrawQuestion } from "./codex-asks.service.ts";
import { isStoppingCommand, runningWorkOf } from "./codex-background.service.ts";
import { isMcpChangeOwed, mcpChangeOf } from "./codex-mcp-servers.policy.ts";
import { restartAnswerOf, restartAskOf } from "./codex-own-questions.policy.ts";

/*
 * Restarting Codex for a change it takes only as it starts, which is its MCP servers: the running Codex is ended and
 * the same thread is opened in a new one (`ensureLiveCodex`), never while a turn runs. Codex lets only one process
 * have a thread, so the new one is opened once the old one is gone, and a command or a subagent the old one still runs
 * would end with it (`codex-restart-end.service.ts`). So with such work running the change waits for it to end, and the
 * person is asked whether to end it and restart now (`codex-own-questions.policy.ts`). "Restart now" is for the work
 * the question named: with other work running since, a subagent's next task included, they are asked again. Subagents
 * that go on starting work would have them asked for ever, so "End everything" is for whatever runs. "Wait" is
 * for the change they were asked about: a later one asks again. What the session holds meanwhile says so: the server is
 * `pending` in Connectors.
 */

function isAllNamed(running: ReadonlyMap<string, string>, named: ReadonlyMap<string, string>): boolean {
  return [...running].every(([work, shownAs]) => named.get(work) === shownAs);
}

/** Whether Codex can be restarted, once no turn runs, for a change it is owed. */
function isRestartDue(state: CodexState): boolean {
  const { live, restartChoice } = state;
  if (!isMcpChangeOwed(state)) {
    return false;
  }
  if (live === undefined) {
    return true;
  }
  if (isStoppingCommand(live)) {
    return false;
  }
  if (restartChoice?.answer === "everything") {
    return true;
  }
  let agreed: ReadonlyMap<string, string> = new Map();
  if (restartChoice?.answer === "restart") {
    agreed = restartChoice.named;
  }
  return isAllNamed(runningWorkOf(live), agreed);
}

/**
 * Answers a change made to what Codex is started with: once Codex has restarted with it, when it can restart now;
 * else at once, since the change is held for when Codex can.
 */
function answerOnceRestarted(state: CodexState, { requestId }: CodexAsked, answer: JsonRecord = {}): void {
  if (state.inFlight === undefined && isRestartDue(state)) {
    state.restartWaiters.push({ requestId, answer });
    return;
  }
  state.deps.writeLine(controlOk(requestId, answer));
}

/** Answers every change that waited for a restart, by whether a Codex could be opened. */
function answerRestartWaiters(state: CodexState): void {
  for (const { requestId, answer } of state.restartWaiters.splice(0)) {
    if (state.live === undefined && state.unusableReason !== undefined) {
      state.deps.writeLine(controlError(requestId, state.unusableReason));
    } else {
      state.deps.writeLine(controlOk(requestId, answer));
    }
  }
}

/** The question and its answer are for what Codex ran and the change it was owed: with either gone, so are they. */
function forgetRestartQuestion(state: CodexState): void {
  if (state.restartQuestion !== undefined) {
    withdrawQuestion(state, state.restartQuestion.questionId);
  }
  state.restartChoice = undefined;
}

/** Whether the person was asked about all of `running`, agreed to end whatever runs, or waits with the change as it is. */
function isAsked(state: CodexState, running: ReadonlyMap<string, string>): boolean {
  const { restartQuestion, restartChoice } = state;
  if (restartChoice?.answer === "wait") {
    return restartChoice.change === mcpChangeOf(state);
  }
  if (restartChoice?.answer === "everything") {
    return true;
  }
  const asked = restartQuestion ?? restartChoice;
  return asked !== undefined && isAllNamed(running, asked.named);
}

/** Asks whether to end what Codex runs and restart it; the question goes when nothing is left to ask. */
function askToRestart(state: CodexState): void {
  const { live } = state;
  if (live === undefined || !isMcpChangeOwed(state)) {
    forgetRestartQuestion(state);
    return;
  }
  const running = runningWorkOf(live);
  if (running.size > 0 && isAsked(state, running)) {
    return;
  }
  forgetRestartQuestion(state);
  if (running.size === 0) {
    return;
  }
  const questionId = putToPerson(state, live, restartAskOf(running.values()), {
    request: undefined,
    agent: undefined,
    isOfTurn: false,
    reply: (answer: JsonRecord | undefined): void => settleRestartQuestion(state, running, answer),
  });
  state.restartQuestion = { questionId, named: running };
}

/** Takes the person's answer about `named`. */
function settleRestartQuestion(
  state: CodexState,
  named: ReadonlyMap<string, string>,
  given: JsonRecord | undefined,
): void {
  state.restartQuestion = undefined;
  if (given === undefined) {
    return;
  }
  state.restartChoice = { answer: restartAnswerOf(given), named, change: mcpChangeOf(state) };
  state.wake();
}

export { answerOnceRestarted, answerRestartWaiters, askToRestart, forgetRestartQuestion, isRestartDue };
