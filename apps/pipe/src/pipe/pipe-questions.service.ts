import type { PipeAnswerQuestionCommand, PipeControlOutcome } from "@seatd/protocol/pipe-control-wire";
import type { DesktopStartSession, DesktopTurnFrames } from "./pipe-desktop.port.ts";
import { parsedSeatLine, type SeatFrame, seatLineOf, seatLineOfFrame } from "./pipe-open-turn.policy.ts";
import type { OpenTurnWatch } from "./pipe-open-turn.service.ts";
import type { DecodedChildLine } from "./pipe-open-turn-output.service.ts";
import { createOwnQuestions, type OwnQuestions } from "./pipe-own-questions.service.ts";
import { type PendingQuestion, responseLineOf } from "./pipe-questions.policy.ts";
import type { Insertion } from "./pipe-relay.types.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";
import { type PipeTimer, SYSTEM_TIMER, within } from "./pipe-timer.service.ts";

/*
 * Permission requests other than AskUserQuestion are observed by id only, never answerable here.
 * Tracks open `AskUserQuestion` `can_use_tool` prompts emitted by a Desktop pipe seat's child so
 * `seatd answer` (via `pipeControl`) can answer or deny them out-of-band, close Desktop's open prompt via
 * `control_cancel_request`, and drop any late racing Desktop `control_response` before it reaches the child.
 * A prompt lives no longer than the program that asked it and the turn it was asked in: the program cancelling
 * it, the turn's `result`, or the program being replaced ends it, and an answer still queued for a program that
 * was replaced is never written to the one that took its place. A subagent's prompt, which names it (`agent_id`),
 * is not the turn's: one in the background goes on past the turn's `result` and waits for its answer there, and the
 * program cancels the prompt of one that is stopped. Nor is one the program asks while no turn runs, as the Codex
 * translator asks whether to restart Codex: the turns that come and go meanwhile leave it open. Whether an answer is
 * still wanted is decided at the moment it would be written, and an answer that cannot be written in time is never
 * written later.
 */

const ASK_USER_QUESTION_TOOL = "AskUserQuestion";
/** How long an answer may wait for its turn to be written, inside the daemon's 10 s window for the outcome. */
const ANSWER_TIMEOUT_MS = 7000;

interface QuestionTracker {
  onChildLine(line: string, decoded?: DecodedChildLine): void;
  tryInterceptStdin(line: string): boolean;
  onChildReplaced(): void;
  readonly ask: OwnQuestions["ask"];
  bindInsert(insert: (line: string, isCurrent: () => boolean) => Promise<Insertion>): void;
  answer(command: PipeAnswerQuestionCommand): Promise<PipeControlOutcome>;
  stop(): void;
}

/** An open permission request, observed only. */
type Approval = Pick<PendingQuestion, "toolUseId" | "isTurns">;

interface TrackerState {
  readonly bridge: Pick<DesktopStartSession, "isJsonRecord" | "recordField" | "stringField" | "wireObject">;
  readonly frames: Pick<DesktopTurnFrames, "controlCancelRequest">;
  readonly stdout: Pick<StdoutRelay, "insertLine">;
  readonly openTurn: Pick<OpenTurnWatch, "clearProgramRequest" | "hasTurnStarted">;
  readonly pending: Map<string, PendingQuestion>;
  readonly own: OwnQuestions;
  readonly approvals: Map<string, Approval>;
  /** Prompts of the running program answered here, whose racing Desktop reply is dropped. */
  readonly answered: Map<string, string>;
  insertToChild: ((line: string, isCurrent: () => boolean) => Promise<Insertion>) | undefined;
  /** Counts the programs that have run under the seat; an answer is written only to the one that asked. */
  generation: number;
  readonly timer: PipeTimer;
  readonly answerTimeoutMs: number;
  isStopped: boolean;
}

function closePrompt(state: TrackerState, requestId: string): void {
  state.pending.delete(requestId);
  state.approvals.delete(requestId);
}

function clearPrompts(state: TrackerState): void {
  state.pending.clear();
  state.approvals.clear();
}

/** The turn ended, and with it what it asked. What a subagent asked, or was asked between turns, still waits. */
function endTurnPrompts(state: TrackerState): void {
  for (const prompts of [state.pending, state.approvals]) {
    for (const [requestId, { isTurns }] of prompts) {
      if (isTurns) {
        prompts.delete(requestId);
      }
    }
  }
}

function observePermission(state: TrackerState, frame: SeatFrame, requestId: string): void {
  const { bridge } = state;
  if (!bridge.isJsonRecord(frame)) {
    return;
  }
  const request = bridge.recordField(frame, "request");
  const tool = bridge.stringField(request, "tool_name");
  if (tool === undefined || tool.trim().length === 0) {
    return;
  }
  const toolUseId = bridge.stringField(request, "tool_use_id") ?? "";
  const isTurns = bridge.stringField(request, "agent_id") === undefined && state.openTurn.hasTurnStarted();
  if (tool === ASK_USER_QUESTION_TOOL) {
    state.approvals.delete(requestId);
    const input = bridge.recordField(request, "input") ?? {};
    // The queued answer belongs to this prompt object. A replay is not a replacement.
    const current = state.pending.get(requestId);
    if (current?.toolUseId === toolUseId && Bun.deepEquals(current.input, input, true)) {
      return;
    }
    state.pending.set(requestId, { requestId, toolUseId, input, isTurns });
  } else {
    state.pending.delete(requestId);
    state.approvals.set(requestId, { toolUseId, isTurns });
  }
}

function observeChildLine(state: TrackerState, line: string, decoded?: DecodedChildLine): void {
  if (state.isStopped) {
    return;
  }
  let current = decoded;
  if (current === undefined) {
    if (!(line.includes("control_") || line.includes('"result"'))) {
      return;
    }
    const frame = parsedSeatLine(line);
    if (frame === undefined) {
      return;
    }
    current = { read: seatLineOfFrame(frame), frame };
  }
  const { read, frame } = current;
  if (read.kind === "result") {
    endTurnPrompts(state);
  } else if (read.kind === "cancel") {
    closePrompt(state, read.requestId);
  } else if (read.kind === "request" && read.subtype === "can_use_tool") {
    observePermission(state, frame, read.requestId);
  }
}

function interceptStdinLine(state: TrackerState, line: string): boolean {
  if (state.isStopped || !line.includes("control_response")) {
    return false;
  }
  const read = seatLineOf(line);
  if (read.kind !== "response") {
    return false;
  }
  const oldTool = state.answered.get(read.requestId);
  if (oldTool !== undefined) {
    const current = (state.pending.get(read.requestId) ?? state.approvals.get(read.requestId))?.toolUseId;
    const parsed = parsedSeatLine(line);
    if (!state.bridge.isJsonRecord(parsed)) {
      return false;
    }
    const outer = state.bridge.recordField(parsed, "response");
    const tool = state.bridge.stringField(state.bridge.recordField(outer, "response"), "toolUseID");
    if (current === undefined || tool === oldTool || tool !== current) {
      state.answered.delete(read.requestId);
      return true;
    }
  }
  closePrompt(state, read.requestId);
  return false;
}

function failedAnswer(
  id: string,
  reason: string,
  errorKind: "transport" | "uncertain" | "not-pending",
): PipeControlOutcome {
  return { id, ok: false, reason, errorKind };
}

/** Once the program has the answer: it no longer waits on the prompt, and Desktop closes its own. */
function closeAnswered(state: TrackerState, requestId: string): void {
  state.openTurn.clearProgramRequest(requestId);
  state.stdout.insertLine(JSON.stringify(state.frames.controlCancelRequest(requestId)));
}

/**
 * The answer is written only if, at the moment its turn to be written comes, the prompt is still the running
 * program's and still open: not answered in Desktop, withdrawn, ended with its turn, or given up on here. That same
 * moment takes it from the open prompts.
 */
function answerGate(
  state: TrackerState,
  match: PendingQuestion,
): { readonly isWriting: boolean; isCurrent(): boolean; giveUp(): void } {
  const askedIn = state.generation;
  let isGivenUp = false;
  const gate = {
    isWriting: false,
    isCurrent: (): boolean => {
      if (
        isGivenUp ||
        state.isStopped ||
        state.generation !== askedIn ||
        state.pending.get(match.requestId) !== match
      ) {
        return false;
      }
      closePrompt(state, match.requestId);
      state.answered.set(match.requestId, match.toolUseId);
      gate.isWriting = true;
      return true;
    },
    giveUp: (): void => {
      isGivenUp = true;
    },
  };
  return gate;
}

async function answerPending(
  state: TrackerState,
  command: PipeAnswerQuestionCommand,
): Promise<PipeControlOutcome> {
  const insert = state.insertToChild;
  if (state.isStopped || insert === undefined) {
    return failedAnswer(command.id, "seat input is closed", "transport");
  }
  const selected = state.own.select(state.pending, command);
  if (!selected.ok) {
    return selected.outcome;
  }
  const { match } = selected;
  const askedIn = state.generation;
  const gate = answerGate(state, match);
  const inserted = insert(responseLineOf(state.bridge, match, command), gate.isCurrent);
  // However late it is written, the program then has its answer, so Desktop's prompt is closed.
  const delivered = inserted.then((result: Insertion): Insertion => {
    if (result === "written" && state.generation === askedIn && !state.pending.has(match.requestId)) {
      closeAnswered(state, match.requestId);
    } else if (gate.isWriting && result !== "written" && state.generation === askedIn) {
      state.answered.delete(match.requestId);
    }
    return result;
  });
  const bounded = await within(state.timer, delivered, { milliseconds: state.answerTimeoutMs });
  if (bounded.kind === "timeout") {
    gate.giveUp();
    if (gate.isWriting) {
      const reason = `the answer was still being written to the program when ${state.answerTimeoutMs} ms ran out; it may still land`;
      return failedAnswer(command.id, reason, "uncertain");
    }
    const reason = `the answer could not be written to the program within ${state.answerTimeoutMs} ms; nothing was written and the question is still open`;
    return failedAnswer(command.id, reason, "transport");
  }
  const insertion = bounded.value;
  if (insertion === "replaced") {
    if (state.generation !== askedIn) {
      return failedAnswer(
        command.id,
        "the program that asked was replaced before the answer reached it",
        "not-pending",
      );
    }
    const reason =
      "the question was answered in Desktop, withdrawn, or ended with its turn before this answer was written";
    return failedAnswer(command.id, reason, "not-pending");
  }
  if (insertion !== "written") {
    return failedAnswer(
      command.id,
      `could not deliver AskUserQuestion response to child (${insertion})`,
      "transport",
    );
  }
  let behavior: "allow" | "deny" = "allow";
  if (command.deny === true) {
    behavior = "deny";
  }
  return { id: command.id, ok: true, requestId: match.requestId, toolUseId: match.toolUseId, behavior };
}

interface QuestionTrackerOptions {
  readonly bridge: Pick<DesktopStartSession, "isJsonRecord" | "recordField" | "stringField" | "wireObject">;
  readonly frames: Pick<DesktopTurnFrames, "controlCancelRequest">;
  readonly stdout: Pick<StdoutRelay, "insertLine">;
  readonly openTurn: Pick<OpenTurnWatch, "clearProgramRequest" | "hasTurnStarted">;
  readonly timer?: PipeTimer | undefined;
  readonly answerTimeoutMs?: number | undefined;
}

function createQuestionTracker(options: QuestionTrackerOptions): QuestionTracker {
  const state: TrackerState = {
    bridge: options.bridge,
    frames: options.frames,
    stdout: options.stdout,
    openTurn: options.openTurn,
    pending: new Map(),
    own: createOwnQuestions(options),
    approvals: new Map(),
    answered: new Map(),
    insertToChild: undefined,
    generation: 0,
    timer: options.timer ?? SYSTEM_TIMER,
    answerTimeoutMs: options.answerTimeoutMs ?? ANSWER_TIMEOUT_MS,
    isStopped: false,
  };
  return {
    onChildLine: (line: string, decoded?: DecodedChildLine): void => observeChildLine(state, line, decoded),
    tryInterceptStdin: (line: string): boolean => state.own.tryTake(line) || interceptStdinLine(state, line),
    ask: state.own.ask,
    onChildReplaced: (): void => {
      state.generation += 1;
      clearPrompts(state);
    },
    bindInsert: (insert: (line: string, isCurrent: () => boolean) => Promise<Insertion>): void => {
      state.insertToChild = insert;
    },
    answer: (command: PipeAnswerQuestionCommand): Promise<PipeControlOutcome> =>
      answerPending(state, command),
    stop: (): void => {
      state.isStopped = true;
      clearPrompts(state);
    },
  };
}

export type { QuestionTracker };
export { createQuestionTracker };
