import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { toolResultBlockOf } from "../acp/acp-frames.policy.ts";
import { stoppedResultFieldsOf } from "../acp/acp-stop-reason.policy.ts";
import { userReplayFrame } from "../acp/acp-user-author.policy.ts";
import type { DesktopHost } from "./desktop-translator.types.ts";
import { framedWire, parseWireLine, wireObject } from "./translator-wire.policy.ts";

/* The frames of a turn as Desktop reads it: the messages in it, what its tool calls gave, and how it ended. */

/** One whole message of the turn, as Claude Code writes it: the assistant's, or the user's with a call's result. */
function messageFrame(
  sessionId: string,
  message: { readonly role: "assistant" | "user"; readonly content: readonly unknown[] },
  options: { readonly uuid: string; readonly toolResult?: Fields | undefined },
): string {
  return framedWire(
    wireObject([
      ["type", message.role],
      ["tool_use_result", options.toolResult],
      ["message", message],
      ["parent_tool_use_id", null],
      ["uuid", options.uuid],
      ["session_id", sessionId],
    ]),
  );
}

/** Who wrote a message of the turn, and under which id. */
interface AssistantOptions {
  readonly uuid: string;
  readonly model: string;
}

function assistantFrame(sessionId: string, block: Fields, options: AssistantOptions): string {
  const { uuid, model } = options;
  const message = { id: `msg_${uuid}`, type: "message", role: "assistant", model, content: [block] } as const;
  return messageFrame(sessionId, message, { uuid });
}

function assistantTextFrame(sessionId: string, text: string, options: AssistantOptions): string {
  return assistantFrame(sessionId, { type: "text", text }, options);
}

function toolUseFrame(
  sessionId: string,
  call: { readonly id: string; readonly name: string; readonly input: Fields },
  options: AssistantOptions,
): string {
  return assistantFrame(sessionId, { type: "tool_use", ...call }, options);
}

function toolResultFrame(
  host: Pick<DesktopHost, "sessionId" | "nextUuid">,
  result: { readonly call: string; readonly text: string; readonly isError: boolean },
  options: { readonly resultUuid: unknown; readonly toolResult?: Fields | undefined },
): string {
  // Reopening Desktop must join this live result to the saved row, even between tool calls.
  let uuid: string;
  if (isName(options.resultUuid)) {
    uuid = options.resultUuid;
  } else {
    uuid = host.nextUuid();
  }
  return messageFrame(
    host.sessionId,
    { role: "user", content: [toolResultBlockOf(result.call, result)] },
    { uuid, toolResult: options.toolResult },
  );
}

/** A message Desktop sent, shown back to it as it wrote it (`acp-user-author.policy.ts`). */
function userEchoFrame(sessionId: string, line: string, options: { readonly uuid: string }): string {
  return framedWire(userReplayFrame(sessionId, parseWireLine(line) ?? {}, options));
}

interface TurnEndingFields {
  readonly subtype: string;
  readonly result: string;
  readonly stopReason: string | null;
  readonly terminalReason?: string;
  readonly errors?: readonly string[];
}

/** How a turn ended, in Claude Code's words for it: one that was stopped is an error of its own kind. */
function turnEndingOf(options: {
  readonly status: string;
  readonly reply: string | null;
  readonly detail?: string | undefined;
  readonly isToolCut?: boolean | undefined;
  readonly hasTranscript?: boolean;
}): TurnEndingFields {
  // The transcript owns the answer. Incomplete reply evidence is not itself a failure of the program.
  if (options.hasTranscript === true && (options.status === "succeeded" || options.status === "incomplete")) {
    return { subtype: "success", result: "", stopReason: "end_turn" };
  }
  if (options.status === "succeeded") {
    return { subtype: "success", result: options.reply ?? "", stopReason: "end_turn" };
  }
  if (options.status === "interrupted") {
    const { subtype, errors, terminalReason, stopReason } = stoppedResultFieldsOf({
      error: undefined,
      isToolCut: options.isToolCut === true,
    });
    return { subtype, errors, terminalReason, stopReason, result: "" };
  }
  const error = options.detail ?? options.status;
  // Claude Code ends a turn the model's service failed as a `success` that is an error; the rest it could not finish.
  let subtype = "error_during_execution";
  if (
    options.status === "failed" ||
    (options.hasTranscript === true && options.status === "lost" && options.detail !== undefined)
  ) {
    subtype = "success";
  }
  return { subtype, result: error, stopReason: null, errors: [error] };
}

/** The answer to a message no turn ever ran: what went wrong, or without an error, that it was stopped. */
function unrunMessageFrame(
  sessionId: string,
  message: { readonly uuid: string; readonly error?: string },
  options: { readonly uuid: string },
): string {
  const { uuid, error } = message;
  let ending = turnEndingOf({ status: "interrupted", reply: null });
  if (error !== undefined) {
    ending = turnEndingOf({ status: "lost", reply: null, detail: error });
  }
  return framedWire(
    wireObject([
      ["type", "result"],
      ["subtype", ending.subtype],
      ["user_message_uuid", uuid],
      ["is_error", true],
      ["duration_ms", 0],
      ["duration_api_ms", 0],
      ["num_turns", 0],
      ["result", ending.result],
      ["stop_reason", ending.stopReason],
      ["terminal_reason", ending.terminalReason],
      ["errors", ending.errors],
      ["uuid", options.uuid],
      ["session_id", sessionId],
    ]),
  );
}

/** An autonomous transcript turn names null explicitly. A stale opener may not claim any reply. */
function resultOwnerOf(
  opener: string | null,
  isOwed: boolean,
  hasTranscript: boolean,
): string | null | undefined {
  if (isOwed || (opener === null && hasTranscript)) {
    return opener;
  }
  return undefined;
}

function turnResultFrame(options: {
  readonly sessionId: string;
  readonly uuid: string;
  readonly userMessageUuid?: string | null | undefined;
  readonly ending: TurnEndingFields;
  /** What it used, in the fields a result has for it. */
  readonly used: Fields;
  readonly spendUsd: number;
  readonly contextTokens?: number | undefined;
}): string {
  const { subtype, result, stopReason, terminalReason, errors } = options.ending;
  return framedWire(
    wireObject([
      ["type", "result"],
      ["subtype", subtype],
      ["user_message_uuid", options.userMessageUuid],
      ["is_error", errors !== undefined],
      ["num_turns", 1],
      ["result", result],
      ["stop_reason", stopReason],
      ["terminal_reason", terminalReason],
      ["total_cost_usd", options.spendUsd],
      ["seatd_context_tokens", options.contextTokens],
      ...Object.entries(options.used),
      ["errors", errors],
      ["uuid", options.uuid],
      ["session_id", options.sessionId],
    ]),
  );
}

export {
  assistantTextFrame,
  resultOwnerOf,
  toolResultFrame,
  toolUseFrame,
  turnEndingOf,
  turnResultFrame,
  unrunMessageFrame,
  userEchoFrame,
};
