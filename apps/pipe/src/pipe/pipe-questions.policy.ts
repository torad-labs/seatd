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
  /** Asked by the turn that ran, which ends it. A subagent's, or one asked between turns, outlives any turn. */
  readonly isTurns: boolean;
}

function selectPending(
  pendingQuestions: ReadonlyMap<string, PendingQuestion>,
  command: PipeAnswerQuestionCommand,
):
  | { readonly ok: true; readonly match: PendingQuestion }
  | { readonly ok: false; readonly outcome: PipeControlOutcome } {
  if (command.toolUseId !== undefined) {
    // Both identifiers are accepted on the wire. An alias collision must never decide which card to answer.
    const matches = [...pendingQuestions.values()].filter(
      (candidate) => candidate.toolUseId === command.toolUseId || candidate.requestId === command.toolUseId,
    );
    const [match] = matches;
    if (matches.length > 1) {
      return {
        ok: false,
        outcome: {
          id: command.id,
          ok: false,
          reason: `multiple matching questions; pass a unique request id (${matches.map((entry) => entry.requestId).join(", ")})`,
          errorKind: "refused",
        },
      };
    }
    if (match !== undefined) {
      return { ok: true, match };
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
