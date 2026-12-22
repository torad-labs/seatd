import type { JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * A message of the model's as Claude streams one: `message_start`, each of its blocks as it is written, and
 * `message_stop`, with the whole of it in one `assistant` message after that. The bridge's drawer
 * (`acp-turn-stream.service.ts`) and the `desktop` translator write their live messages with these.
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
function toolUseEvents(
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
    blockStopEvent(index),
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
  toolUseEvents,
  writtenBlockOf,
};
