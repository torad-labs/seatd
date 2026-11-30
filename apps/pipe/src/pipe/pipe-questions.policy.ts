import type { PipeAnswerQuestionCommand, PipeControlOutcome } from "@seatd/protocol/pipe-control-wire";
import type { DesktopRecord, DesktopStartSession } from "./pipe-desktop.port.ts";

/*
 * Which of a program's open `AskUserQuestion` prompts an answer from `seatd answer` is for, and the
 * `control_response` that gives the program that answer as Desktop would have written it.
 */

const DEFAULT_DENY_MESSAGE = "The user declined to answer these questions.";

interface PendingQuestion {
  readonly requestId: string;
  /** Empty when the program's request named no tool use. */
  readonly toolUseId: string;
  readonly input: DesktopRecord;
}

function selectPending(
  pendingQuestions: ReadonlyMap<string, PendingQuestion>,
  command: PipeAnswerQuestionCommand,
):
  | { readonly ok: true; readonly match: PendingQuestion }
  | { readonly ok: false; readonly outcome: PipeControlOutcome } {
  if (command.toolUseId !== undefined) {
    // The id is the prompt's tool use, or its request id when it named none, as the list of open prompts gives it.
    for (const candidate of pendingQuestions.values()) {
      if (candidate.toolUseId === command.toolUseId || candidate.requestId === command.toolUseId) {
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
  if (pendingQuestions.size === 0) {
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
  if (pendingQuestions.size > 1) {
    const ids = [...pendingQuestions.values()].map((entry) => entry.toolUseId || entry.requestId);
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
  const [sole] = pendingQuestions.values();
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
  let toolField: DesktopRecord = {};
  if (match.toolUseId.length > 0) {
    toolField = bridge.wireObject([["toolUseID", match.toolUseId]]);
  }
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

export type { PendingQuestion };
export { DEFAULT_DENY_MESSAGE, responseLineOf, selectPending };
