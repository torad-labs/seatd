import type { TraceEvent } from "./_acp-model-trace.ts";
import type { JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/* The lines a hand-built session-model trace is made of, for testing the checker without the translator. */

function frame(line: JsonRecord): TraceEvent {
  return { kind: "frame", line };
}

function answer(id: string, body: JsonRecord = {}): TraceEvent {
  const response = wireObject([
    ["subtype", "success"],
    ["request_id", id],
    ["response", body],
  ]);
  return frame({ type: "control_response", response });
}

function refusal(id: string, error: string): TraceEvent {
  const response = wireObject([
    ["subtype", "error"],
    ["request_id", id],
    ["error", error],
  ]);
  return frame({ type: "control_response", response });
}

function result(uuid: string | null, isError = false): TraceEvent {
  return frame(
    wireObject([
      ["type", "result"],
      ["subtype", "success"],
      ["user_message_uuid", uuid],
      ["is_error", isError],
    ]),
  );
}

/** The result of a message a Stop reached before `agy` was given it, as the translator ends a stopped turn. */
function stoppedResult(uuid: string): TraceEvent {
  return frame(
    wireObject([
      ["type", "result"],
      ["subtype", "success"],
      ["user_message_uuid", uuid],
      ["is_error", false],
      ["stop_reason", "cancelled"],
    ]),
  );
}

/** Desktop's Stop, under request id `id`, and its answer. */
function stop(id: string): readonly TraceEvent[] {
  return [{ kind: "control", id, request: { subtype: "interrupt" } }, answer(id)];
}

function drawn(text: string): TraceEvent {
  return frame({
    type: "stream_event",
    event: { type: "content_block_delta", delta: { type: "text_delta", text } },
  });
}

function card(id: string): TraceEvent {
  return frame(
    wireObject([
      ["type", "control_request"],
      ["request_id", id],
      ["request", { subtype: "can_use_tool" }],
    ]),
  );
}

function withdrawal(id: string, uuid: string): readonly TraceEvent[] {
  const request = wireObject([
    ["subtype", "cancel_async_message"],
    ["message_uuid", uuid],
  ]);
  const body = wireObject([
    ["cancelled", true],
    ["message_uuid", uuid],
  ]);
  return [{ kind: "control", id, request }, answer(id, body)];
}

export { answer, card, drawn, frame, refusal, result, stop, stoppedResult, withdrawal };
