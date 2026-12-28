import type { JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * Claude Code finishes each streamed block with one assistant frame immediately before content_block_stop.
 * The message_delta supplies the stop reason after the last block. The direct bridge and translator share both.
 */

const ZERO_USAGE: JsonRecord = wireObject([
  ["input_tokens", 0],
  ["output_tokens", 0],
]);

interface WrittenMessage {
  readonly id: string;
  readonly model: string;
  readonly content: readonly JsonRecord[];
  /** None while it is still being written. */
  readonly stopReason: string | null;
}

function assistantMessageOf({ id, model, content, stopReason }: WrittenMessage): JsonRecord {
  return wireObject([
    ["id", id],
    ["type", "message"],
    ["role", "assistant"],
    ["model", model],
    ["content", content],
    ["stop_reason", stopReason],
    ["stop_sequence", null],
    ["usage", ZERO_USAGE],
  ]);
}

function messageStartEvent(id: string, model: string): JsonRecord {
  return {
    type: "message_start",
    message: assistantMessageOf({ id, model, content: [], stopReason: null }),
  };
}

function writtenBlockOf(kind: "text" | "thinking", text: string): JsonRecord {
  if (kind === "text") {
    return { type: "text", text };
  }
  return { type: "thinking", thinking: text };
}

function blockStartEvent(index: number, block: JsonRecord): JsonRecord {
  return wireObject([
    ["type", "content_block_start"],
    ["index", index],
    ["content_block", block],
  ]);
}

function blockDeltaEvent(index: number, kind: "text" | "thinking", text: string): JsonRecord {
  let delta: JsonRecord = { type: "text_delta", text };
  if (kind === "thinking") {
    delta = { type: "thinking_delta", thinking: text };
  }
  return { type: "content_block_delta", index, delta };
}

function blockStopEvent(index: number): JsonRecord {
  return { type: "content_block_stop", index };
}

/** A call the model makes, which is known whole when it is shown. */
function toolUseStartEvents(
  index: number,
  call: { readonly id: string; readonly name: string; readonly input: JsonRecord },
): readonly JsonRecord[] {
  const { id, name, input } = call;
  const delta = wireObject([
    ["type", "input_json_delta"],
    ["partial_json", JSON.stringify(input)],
  ]);
  return [
    blockStartEvent(index, { type: "tool_use", id, name, input: {} }),
    { type: "content_block_delta", index, delta },
  ];
}

function messageEndEvents(stopReason: string): readonly JsonRecord[] {
  const delta = wireObject([
    ["stop_reason", stopReason],
    ["stop_sequence", null],
  ]);
  const usage = wireObject([["output_tokens", 0]]);
  return [{ type: "message_delta", delta, usage }, { type: "message_stop" }];
}

export {
  assistantMessageOf,
  blockDeltaEvent,
  blockStartEvent,
  blockStopEvent,
  messageEndEvents,
  messageStartEvent,
  toolUseStartEvents,
  writtenBlockOf,
};
