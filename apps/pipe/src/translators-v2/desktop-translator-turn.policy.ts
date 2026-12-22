import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { toolResultBlockOf } from "../acp/acp-frames.policy.ts";
import { stoppedResultFieldsOf } from "../acp/acp-stop-reason.policy.ts";
import { framedWire, parseWireLine, wireObject } from "./translator-wire.policy.ts";

/* The frames of a turn as Desktop reads it: the messages in it, what its tool calls gave, and how it ended. */

/** One whole message of the turn, as Claude Code writes it: the assistant's, or the user's with a call's result. */
function messageFrame(
  sessionId: string,
  message: { readonly role: "assistant" | "user"; readonly content: readonly unknown[] },
  options: { readonly uuid: string },
): string {
  return framedWire(
    wireObject([
      ["type", message.role],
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
  sessionId: string,
  result: { readonly call: string; readonly text: string; readonly isError: boolean },
  options: { readonly uuid: string },
): string {
  return messageFrame(
    sessionId,
    { role: "user", content: [toolResultBlockOf(result.call, result)] },
    options,
  );
}

function userEchoFrame(sessionId: string, line: string, options: { readonly uuid: string }): string {
  return framedWire({
    ...(parseWireLine(line) ?? {}),
    ...wireObject([
      ["type", "user"],
      ["uuid", options.uuid],
      ["session_id", sessionId],
      ["parent_tool_use_id", null],
      ["isReplay", true],
    ]),
  });
}

/** The answer to a message no turn ever ran. */
function unrunMessageFrame(
  sessionId: string,
  message: { readonly uuid: string; readonly error: string },
  options: { readonly uuid: string },
): string {
  return framedWire(
    wireObject([
      ["type", "result"],
      ["subtype", "error_during_execution"],
      ["user_message_uuid", message.uuid],
      ["is_error", true],
      ["duration_ms", 0],
      ["duration_api_ms", 0],
      ["num_turns", 0],
      ["result", message.error],
      ["errors", [message.error]],
      ["uuid", options.uuid],
      ["session_id", sessionId],
    ]),
  );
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
}): TurnEndingFields {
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
  if (options.status === "failed") {
    subtype = "success";
  }
  return { subtype, result: error, stopReason: null, errors: [error] };
}

function turnResultFrame(options: {
  readonly sessionId: string;
  readonly uuid: string;
  readonly userMessageUuid?: string | undefined;
  readonly status: string;
  readonly reply: string | null;
  /** What the program said of a turn that did not succeed. */
  readonly detail?: string | undefined;
  /** Whether a tool call was still running when the turn ended. */
  readonly isToolCut?: boolean | undefined;
  readonly tokens: number;
  readonly spendUsd: number;
  readonly contextTokens?: number | undefined;
}): string {
  const { subtype, result, stopReason, terminalReason, errors } = turnEndingOf(options);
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
      ["seatd_usage_tokens", options.tokens],
      ["seatd_context_tokens", options.contextTokens],
      ["errors", errors],
      ["uuid", options.uuid],
      ["session_id", options.sessionId],
    ]),
  );
}

export {
  assistantTextFrame,
  toolResultFrame,
  toolUseFrame,
  turnResultFrame,
  unrunMessageFrame,
  userEchoFrame,
};
