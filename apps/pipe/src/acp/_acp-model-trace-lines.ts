import { messageText, resultOf, type Trace, type TraceEvent } from "./_acp-model-trace.ts";
import type { JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import type { PressQueue } from "./acp-send-now.types.ts";
import { userReplayFrame } from "./acp-user-author.policy.ts";

/* The lines a hand-built session-model trace is made of, for testing the checker without the translator. */

function frame(line: JsonRecord): TraceEvent {
  return { kind: "frame", line };
}

/** Desktop is shown message `uuid` as taken in: its echo. */
function echo(uuid: string): TraceEvent {
  const line = { type: "user", message: { role: "user", content: messageText(uuid) } };
  return frame(userReplayFrame("session-1", line, { uuid }));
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
      ["subtype", "error_during_execution"],
      ["user_message_uuid", uuid],
      ["is_error", true],
      ["errors", ["[ede_diagnostic] interrupted"]],
      ["stop_reason", "cancelled"],
      ["terminal_reason", "aborted_streaming"],
    ]),
  );
}

/** Desktop's Stop, under request id `id`, and its answer. */
function stop(id: string): readonly TraceEvent[] {
  return [{ kind: "control", id, request: { subtype: "interrupt" } }, answer(id)];
}

/**
 * `trace` with the turn `opener` opened ending with no result: `agy` let go of its message unread, and is given it again
 * joined behind `next`.
 */
function endedWithNone(trace: Trace, opener: string, next: string): Trace {
  return trace.flatMap((event): Trace => {
    if (event.kind === "frame" && resultOf(event.line)?.uuid === opener) {
      return [];
    }
    if (event.kind === "prompt" && event.message === next) {
      return [{ ...event, joined: [opener] }];
    }
    return [event];
  });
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

function sendNow(
  outcome: "applied" | "too_late",
  uuid = "user-2",
  pressed: { readonly atPress?: PressQueue } = {},
): readonly TraceEvent[] {
  const request = wireObject([
    ["subtype", "update_queued_message"],
    ["message_uuid", uuid],
    ["priority", "now"],
  ]);
  return [{ kind: "control", id: "d-1", request, ...pressed }, answer("d-1", { outcome })];
}

export {
  answer,
  card,
  drawn,
  echo,
  endedWithNone,
  frame,
  refusal,
  result,
  sendNow,
  stop,
  stoppedResult,
  withdrawal,
};
