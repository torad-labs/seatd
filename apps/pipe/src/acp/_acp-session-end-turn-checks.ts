import type { Trace, TraceEvent } from "./_acp-model-trace.ts";
import type { Violation } from "./_acp-session-invariants.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * Claude Desktop's renderer treats `stop_reason: "end_turn"` on an `assistant` or `message_delta` frame as turn
 * completion (`endTurnSeen = true`), switching the composer back to default priority, while `LocalSessionManager`
 * keeps `isRunning = true` until `{ type: "result" }` arrives. Because `finishTurn` emits `closeMessage` and
 * `resultFrame` synchronously with no `await` in between, any non-closing frame or non-frame trace event between
 * `end_turn` and `result` — or an unclosed `end_turn` at any settled operation boundary — violates the contract.
 */

const INVARIANT = "Desktop is never given stop_reason end_turn while a turn stays open";

type EndTurnPhase = "none" | "delta" | "assistant";

function isTopLevelFrame(line: JsonRecord): boolean {
  return line.parent_tool_use_id === undefined || line.parent_tool_use_id === null;
}

function checkIdleFrame(line: JsonRecord): EndTurnPhase {
  if (line.type === "stream_event") {
    const event = recordField(line, "event");
    const isEndDelta =
      stringField(event, "type") === "message_delta" &&
      stringField(recordField(event, "delta"), "stop_reason") === "end_turn";
    if (isEndDelta) {
      return "delta";
    }
  } else if (
    line.type === "assistant" &&
    stringField(recordField(line, "message"), "stop_reason") === "end_turn"
  ) {
    return "assistant";
  }
  return "none";
}

function checkDeltaFrame(line: JsonRecord, found: Violation[]): "delta" | "assistant" {
  if (line.type === "stream_event") {
    const eventType = stringField(recordField(line, "event"), "type");
    if (eventType === "message_stop") {
      return "delta";
    }
    found.push({
      invariant: INVARIANT,
      subject: `stream event ${eventType ?? "unknown"} followed stop_reason end_turn before result`,
    });
    return "delta";
  }
  if (line.type === "assistant") {
    const stopReason = stringField(recordField(line, "message"), "stop_reason");
    if (stopReason === "end_turn") {
      return "assistant";
    }
    found.push({
      invariant: INVARIANT,
      subject: `assistant stop_reason ${stopReason ?? "null"} followed an end_turn message_delta`,
    });
    return "delta";
  }
  found.push({
    invariant: INVARIANT,
    subject: `frame ${stringField(line, "type") ?? "unknown"} followed stop_reason end_turn before result`,
  });
  return "delta";
}

function stepEndTurnFrame(phase: EndTurnPhase, line: JsonRecord, found: Violation[]): EndTurnPhase {
  if (!isTopLevelFrame(line)) {
    return phase;
  }
  if (line.type === "result") {
    return "none";
  }
  if (phase === "none") {
    return checkIdleFrame(line);
  }
  if (phase === "delta") {
    return checkDeltaFrame(line, found);
  }
  found.push({
    invariant: INVARIANT,
    subject: `frame ${stringField(line, "type") ?? "unknown"} followed assistant end_turn before result`,
  });
  return phase;
}

function stepEndTurnEvent(phase: EndTurnPhase, event: TraceEvent, found: Violation[]): EndTurnPhase {
  if (event.kind === "frame") {
    return stepEndTurnFrame(phase, event.line, found);
  }
  if (phase !== "none") {
    found.push({
      invariant: INVARIANT,
      subject: `${event.kind} occurred after stop_reason end_turn before result`,
    });
  }
  return phase;
}

/** Checks emitted Desktop frames for any `stop_reason: "end_turn"` not immediately closed by `result`. */
function endTurnFrameViolations(frames: readonly JsonRecord[]): readonly Violation[] {
  const found: Violation[] = [];
  let phase: EndTurnPhase = "none";
  for (const line of frames) {
    phase = stepEndTurnFrame(phase, line, found);
  }
  if (phase !== "none") {
    found.push({ invariant: INVARIANT, subject: "stop_reason end_turn was emitted with no closing result" });
  }
  return found;
}

/** Checks a session-model trace for any `stop_reason: "end_turn"` emitted while a turn stays open. */
function endTurnViolations(trace: Trace): readonly Violation[] {
  const found: Violation[] = [];
  let phase: EndTurnPhase = "none";
  for (const event of trace) {
    phase = stepEndTurnEvent(phase, event, found);
  }
  if (phase !== "none") {
    found.push({ invariant: INVARIANT, subject: "stop_reason end_turn was emitted with no closing result" });
  }
  return found;
}

export { endTurnFrameViolations, endTurnViolations };
