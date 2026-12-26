import type { PipeAnswerQuestionCommand } from "@seatd/protocol/pipe-control-wire";
import type { DesktopStartSession, DesktopTurnFrames } from "./pipe-desktop.port.ts";
import { parsedSeatLine } from "./pipe-open-turn.policy.ts";
import { type PendingQuestion, selectPending } from "./pipe-questions.policy.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";

/*
 * Questions the launcher itself asks the person, on the card Desktop shows for a program's AskUserQuestion, so either
 * Desktop or `seatd answer` settles one. They belong to no program and no turn: one stays until it is answered or
 * withdrawn, and no answer to one, however late, reaches a program.
 */

const OWN_ID_PREFIX = "seatd-pipe-question-";

interface LauncherQuestion {
  readonly header: string;
  readonly question: string;
  readonly options: readonly { readonly label: string; readonly description: string }[];
}

/** Told the labels picked; none when the person declined to answer. */
type OnAnswer = (picked: readonly string[]) => void;

interface OwnQuestions {
  /** Shows the question, and answers what withdraws it. */
  ask(asked: LauncherQuestion, onAnswer: OnAnswer): () => void;
  /** Takes Desktop's answer `line` when it is to a question of the launcher's, open or not. */
  tryTake(line: string): boolean;
  /**
   * Which of the program's `pending` questions and the launcher's own an answer from outside Desktop is for. One of
   * the launcher's own is settled by it here; one of the program's is still to be answered.
   */
  select(
    pending: ReadonlyMap<string, PendingQuestion>,
    command: PipeAnswerQuestionCommand,
  ): ReturnType<typeof selectPending>;
}

interface OwnState {
  readonly bridge: DesktopStartSession;
  readonly frames: Pick<DesktopTurnFrames, "controlCancelRequest">;
  readonly stdout: Pick<StdoutRelay, "insertLine">;
  readonly open: Map<string, PendingQuestion>;
  readonly onAnswer: Map<string, OnAnswer>;
}

function cardOf({ bridge }: OwnState, { requestId, toolUseId, input }: PendingQuestion): string {
  const request = bridge.wireObject([
    ["subtype", "can_use_tool"],
    ["tool_name", "AskUserQuestion"],
    ["input", input],
    ["tool_use_id", toolUseId],
    ["title", "AskUserQuestion"],
    ["display_name", "AskUserQuestion"],
  ]);
  return JSON.stringify(
    bridge.wireObject([
      ["type", "control_request"],
      ["request_id", requestId],
      ["request", request],
    ]),
  );
}

/** Takes the question from the open ones, and answers who hears of it; undefined when it was not open. */
function closeQuestion(state: OwnState, requestId: string): OnAnswer | undefined {
  const onAnswer = state.onAnswer.get(requestId);
  state.open.delete(requestId);
  state.onAnswer.delete(requestId);
  return onAnswer;
}

function withdrawCard(state: OwnState, requestId: string): void {
  state.stdout.insertLine(JSON.stringify(state.frames.controlCancelRequest(requestId)));
}

function askQuestion(state: OwnState, asked: LauncherQuestion, onAnswer: OnAnswer): () => void {
  const { header, question, options } = asked;
  const requestId = `${OWN_ID_PREFIX}${crypto.randomUUID()}`;
  const input = { questions: [{ question, header, options, multiSelect: false }] };
  const pending = { requestId, toolUseId: `toolu_${requestId}`, input, isAgents: false };
  state.open.set(requestId, pending);
  state.onAnswer.set(requestId, onAnswer);
  state.stdout.insertLine(cardOf(state, pending));
  return (): void => {
    if (closeQuestion(state, requestId) !== undefined) {
      withdrawCard(state, requestId);
    }
  };
}

function takeDesktopAnswer(state: OwnState, line: string): boolean {
  if (!line.includes(OWN_ID_PREFIX)) {
    return false;
  }
  const { isJsonRecord, recordField, stringField } = state.bridge;
  const frame = parsedSeatLine(line);
  if (!isJsonRecord(frame) || frame.type !== "control_response") {
    return false;
  }
  const response = recordField(frame, "response");
  const requestId = stringField(response, "request_id") ?? "";
  if (!requestId.startsWith(OWN_ID_PREFIX)) {
    return false;
  }
  const answers = recordField(recordField(recordField(response, "response"), "updatedInput"), "answers");
  const picked = Object.keys(answers ?? {}).map((question) => stringField(answers, question) ?? "");
  closeQuestion(state, requestId)?.(picked);
  return true;
}

function selectQuestion(
  state: OwnState,
  pending: ReadonlyMap<string, PendingQuestion>,
  command: PipeAnswerQuestionCommand,
): ReturnType<typeof selectPending> {
  const selected = selectPending(new Map([...pending, ...state.open]), command);
  if (!(selected.ok && state.open.has(selected.match.requestId))) {
    return selected;
  }
  const { requestId, toolUseId } = selected.match;
  const onAnswer = closeQuestion(state, requestId);
  withdrawCard(state, requestId);
  const answered = { id: command.id, ok: true, requestId, toolUseId } as const;
  if (command.deny === true) {
    onAnswer?.([]);
    return { ok: false, outcome: { ...answered, behavior: "deny" } };
  }
  onAnswer?.(Object.values(command.answers ?? {}));
  return { ok: false, outcome: { ...answered, behavior: "allow" } };
}

function createOwnQuestions(options: Pick<OwnState, "bridge" | "frames" | "stdout">): OwnQuestions {
  const { bridge, frames, stdout } = options;
  const state: OwnState = { bridge, frames, stdout, open: new Map(), onAnswer: new Map() };
  return {
    ask: (asked: LauncherQuestion, onAnswer: OnAnswer): (() => void) => askQuestion(state, asked, onAnswer),
    tryTake: (line: string): boolean => takeDesktopAnswer(state, line),
    select: (
      pending: ReadonlyMap<string, PendingQuestion>,
      command: PipeAnswerQuestionCommand,
    ): ReturnType<typeof selectPending> => selectQuestion(state, pending, command),
  };
}

export type { LauncherQuestion, OwnQuestions };
export { createOwnQuestions };
