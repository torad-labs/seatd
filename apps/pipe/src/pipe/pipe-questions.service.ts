import type { PipeAnswerQuestionCommand, PipeControlOutcome } from "@seatd/protocol/pipe-control-wire";
import type { DesktopRecord, DesktopStartSession, DesktopTurnFrames } from "./pipe-desktop.port.ts";
import type { OpenTurnWatch } from "./pipe-open-turn.service.ts";
import type { Insertion } from "./pipe-relay.types.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";

/*
 * Tracks open `AskUserQuestion` `can_use_tool` prompts emitted by a Desktop pipe seat's child so
 * `seatd answer` (via `pipeControl`) can answer or deny them out-of-band, close Desktop's open prompt via
 * `control_cancel_request`, and drop any late racing Desktop `control_response` before it reaches the child.
 */

const ASK_USER_QUESTION_TOOL = "AskUserQuestion";
const DEFAULT_DENY_MESSAGE = "The user declined to answer these questions.";

interface PendingQuestion {
  readonly requestId: string;
  readonly toolUseId: string;
  readonly input: DesktopRecord;
}

interface QuestionTracker {
  onChildLine(line: string): void;
  tryInterceptStdin(line: string): boolean;
  onChildReplaced(): void;
  bindInsert(insert: (line: string) => Promise<Insertion>): void;
  answer(command: PipeAnswerQuestionCommand): Promise<PipeControlOutcome>;
  stop(): void;
}

interface TrackerState {
  readonly bridge: Pick<DesktopStartSession, "isJsonRecord" | "recordField" | "stringField" | "wireObject">;
  readonly frames: Pick<DesktopTurnFrames, "controlCancelRequest">;
  readonly stdout: Pick<StdoutRelay, "insertLine">;
  readonly openTurn: Pick<OpenTurnWatch, "clearProgramRequest">;
  readonly pending: Map<string, PendingQuestion>;
  readonly answered: Set<string>;
  insertToChild: ((line: string) => Promise<Insertion>) | undefined;
  isStopped: boolean;
}

function parseJsonRecord(
  bridge: Pick<DesktopStartSession, "isJsonRecord">,
  line: string,
): DesktopRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    if (bridge.isJsonRecord(parsed)) {
      return parsed;
    }
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
  return undefined;
}

function observeChildLine(state: TrackerState, line: string): void {
  if (state.isStopped) {
    return;
  }
  if (!(line.includes("control_request") || line.includes("control_cancel_request"))) {
    return;
  }
  const parsed = parseJsonRecord(state.bridge, line);
  const frameType = state.bridge.stringField(parsed, "type");
  if (frameType === "control_cancel_request") {
    const requestId = state.bridge.stringField(parsed, "request_id");
    if (requestId !== undefined) {
      state.pending.delete(requestId);
    }
    return;
  }
  if (frameType !== "control_request") {
    return;
  }
  const requestId = state.bridge.stringField(parsed, "request_id");
  const request = state.bridge.recordField(parsed, "request");
  if (
    requestId === undefined ||
    state.bridge.stringField(request, "subtype") !== "can_use_tool" ||
    state.bridge.stringField(request, "tool_name") !== ASK_USER_QUESTION_TOOL
  ) {
    return;
  }
  const toolUseId = state.bridge.stringField(request, "tool_use_id") ?? "";
  const input = state.bridge.recordField(request, "input") ?? {};
  state.pending.set(requestId, { requestId, toolUseId, input });
}

function interceptStdinLine(state: TrackerState, line: string): boolean {
  if (state.isStopped || (state.pending.size === 0 && state.answered.size === 0)) {
    return false;
  }
  if (!line.includes("control_response")) {
    return false;
  }
  const parsed = parseJsonRecord(state.bridge, line);
  if (state.bridge.stringField(parsed, "type") !== "control_response") {
    return false;
  }
  const response = state.bridge.recordField(parsed, "response");
  const requestId = state.bridge.stringField(response, "request_id");
  if (requestId === undefined) {
    return false;
  }
  if (state.answered.delete(requestId)) {
    return true;
  }
  state.pending.delete(requestId);
  return false;
}

function selectPending(
  state: TrackerState,
  command: PipeAnswerQuestionCommand,
):
  | { readonly ok: true; readonly match: PendingQuestion }
  | { readonly ok: false; readonly outcome: PipeControlOutcome } {
  if (command.toolUseId !== undefined) {
    for (const candidate of state.pending.values()) {
      if (candidate.toolUseId === command.toolUseId) {
        return { ok: true, match: candidate };
      }
    }
    return {
      ok: false,
      outcome: {
        id: command.id,
        ok: false,
        reason: `no pending AskUserQuestion matching toolUseId "${command.toolUseId}"`,
        errorKind: "not-pending",
      },
    };
  }
  if (state.pending.size === 0) {
    return {
      ok: false,
      outcome: {
        id: command.id,
        ok: false,
        reason: "no pending AskUserQuestion on seat",
        errorKind: "not-pending",
      },
    };
  }
  if (state.pending.size > 1) {
    const ids = [...state.pending.values()].map((entry) => entry.toolUseId || entry.requestId);
    return {
      ok: false,
      outcome: {
        id: command.id,
        ok: false,
        reason: `multiple pending AskUserQuestion prompts; pass toolUseId (${ids.join(", ")})`,
        errorKind: "refused",
      },
    };
  }
  const [sole] = state.pending.values();
  if (sole === undefined) {
    return {
      ok: false,
      outcome: {
        id: command.id,
        ok: false,
        reason: "no pending AskUserQuestion on seat",
        errorKind: "not-pending",
      },
    };
  }
  return { ok: true, match: sole };
}

function responseLineOf(
  bridge: Pick<DesktopStartSession, "wireObject">,
  match: PendingQuestion,
  command: PipeAnswerQuestionCommand,
): string {
  const toolField = bridge.wireObject([["toolUseID", match.toolUseId]]);
  const requestField = bridge.wireObject([["request_id", match.requestId]]);
  if (command.deny === true) {
    return JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        ...requestField,
        response: {
          behavior: "deny",
          message: command.message ?? DEFAULT_DENY_MESSAGE,
          ...toolField,
        },
      },
    });
  }
  return JSON.stringify({
    type: "control_response",
    response: {
      subtype: "success",
      ...requestField,
      response: {
        behavior: "allow",
        updatedInput: {
          ...match.input,
          answers: command.answers ?? {},
          ...(command.annotations !== undefined && { annotations: command.annotations }),
        },
        ...toolField,
      },
    },
  });
}

async function answerPending(
  state: TrackerState,
  command: PipeAnswerQuestionCommand,
): Promise<PipeControlOutcome> {
  if (state.isStopped || state.insertToChild === undefined) {
    return { id: command.id, ok: false, reason: "seat input is closed", errorKind: "transport" };
  }
  const selected = selectPending(state, command);
  if (!selected.ok) {
    return selected.outcome;
  }
  const { match } = selected;
  state.pending.delete(match.requestId);
  state.answered.add(match.requestId);
  const insertion = await state.insertToChild(responseLineOf(state.bridge, match, command));
  if (insertion !== "written") {
    state.answered.delete(match.requestId);
    return {
      id: command.id,
      ok: false,
      reason: `could not deliver AskUserQuestion response to child (${insertion})`,
      errorKind: "transport",
    };
  }
  state.openTurn.clearProgramRequest(match.requestId);
  state.stdout.insertLine(JSON.stringify(state.frames.controlCancelRequest(match.requestId)));
  let behavior: "allow" | "deny" = "allow";
  if (command.deny === true) {
    behavior = "deny";
  }
  return {
    id: command.id,
    ok: true,
    requestId: match.requestId,
    toolUseId: match.toolUseId,
    behavior,
  };
}

interface QuestionTrackerOptions {
  readonly bridge: Pick<DesktopStartSession, "isJsonRecord" | "recordField" | "stringField" | "wireObject">;
  readonly frames: Pick<DesktopTurnFrames, "controlCancelRequest">;
  readonly stdout: Pick<StdoutRelay, "insertLine">;
  readonly openTurn: Pick<OpenTurnWatch, "clearProgramRequest">;
}

function createQuestionTracker(options: QuestionTrackerOptions): QuestionTracker {
  const state: TrackerState = {
    bridge: options.bridge,
    frames: options.frames,
    stdout: options.stdout,
    openTurn: options.openTurn,
    pending: new Map(),
    answered: new Set(),
    insertToChild: undefined,
    isStopped: false,
  };
  return {
    onChildLine: (line: string): void => observeChildLine(state, line),
    tryInterceptStdin: (line: string): boolean => interceptStdinLine(state, line),
    onChildReplaced: (): void => {
      state.pending.clear();
    },
    bindInsert: (insert: (line: string) => Promise<Insertion>): void => {
      state.insertToChild = insert;
    },
    answer: (command: PipeAnswerQuestionCommand): Promise<PipeControlOutcome> =>
      answerPending(state, command),
    stop: (): void => {
      state.isStopped = true;
      state.pending.clear();
      state.answered.clear();
    },
  };
}

export type { QuestionTracker };
export { createQuestionTracker, DEFAULT_DENY_MESSAGE };
