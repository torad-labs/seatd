import { framesOf, type Trace } from "./_acp-model-trace.ts";
import type { Violation } from "./_acp-session-invariants.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * Claude Desktop's renderer treats `stop_reason: "end_turn"` on an `assistant` or `message_delta` frame as turn
 * completion (`endTurnSeen = true`), switching the composer back to default priority, while `LocalSessionManager`
 * keeps `isRunning = true` until `{ type: "result" }` arrives. Any mid-turn `end_turn` without an immediately
 * following `result` splits the two halves and traps subsequent user sends in Desktop's deferred queue.
 */

const INVARIANT = "Desktop is never given stop_reason end_turn while a turn stays open";
const STREAM_ACTIVITY_EVENTS: ReadonlySet<string> = new Set([
  "message_start",
  "content_block_start",
  "content_block_delta",
  "content_block_stop",
]);

type EndTurnPhase = "none" | "delta" | "assistant";

function isTopLevelFrame(line: JsonRecord): boolean {
  return line.parent_tool_use_id === undefined || line.parent_tool_use_id === null;
}

function checkStreamFrame(phase: EndTurnPhase, line: JsonRecord, found: Violation[]): EndTurnPhase {
  const event = recordField(line, "event");
  const eventType = stringField(event, "type");
  if (
    eventType === "message_delta" &&
    stringField(recordField(event, "delta"), "stop_reason") === "end_turn"
  ) {
    if (phase !== "none") {
      found.push({ invariant: INVARIANT, subject: "a second end_turn message_delta arrived before result" });
    }
    return "delta";
  }
  if (phase !== "none" && eventType !== undefined && STREAM_ACTIVITY_EVENTS.has(eventType)) {
    found.push({
      invariant: INVARIANT,
      subject: `stream event ${eventType} followed stop_reason end_turn before result`,
    });
  }
  return phase;
}

function checkAssistantFrame(phase: EndTurnPhase, line: JsonRecord, found: Violation[]): EndTurnPhase {
  const stopReason = stringField(recordField(line, "message"), "stop_reason");
  if (phase === "assistant") {
    found.push({
      invariant: INVARIANT,
      subject: "another assistant message followed stop_reason end_turn before result",
    });
  }
  if (stopReason === "end_turn") {
    return "assistant";
  }
  if (phase === "delta") {
    found.push({
      invariant: INVARIANT,
      subject: `assistant stop_reason ${stopReason ?? "null"} followed an end_turn message_delta`,
    });
  }
  return phase;
}

function stepEndTurnPhase(phase: EndTurnPhase, line: JsonRecord, found: Violation[]): EndTurnPhase {
  if (line.type === "result") {
    return "none";
  }
  if (line.type === "stream_event") {
    return checkStreamFrame(phase, line, found);
  }
  if (line.type === "assistant") {
    return checkAssistantFrame(phase, line, found);
  }
  if (phase !== "none" && line.type === "user") {
    found.push({
      invariant: INVARIANT,
      subject: "a user frame followed stop_reason end_turn before result",
    });
  } else if (phase !== "none" && line.type === "system" && line.subtype === "compact_boundary") {
    found.push({
      invariant: INVARIANT,
      subject: "a compact_boundary followed stop_reason end_turn before result",
    });
  }
  return phase;
}

/** Checks a sequence of emitted Desktop frames for any `stop_reason: "end_turn"` not immediately closed by `result`. */
function endTurnFrameViolations(
  frames: readonly JsonRecord[],
  options: { readonly isEnd: boolean },
): readonly Violation[] {
  const found: Violation[] = [];
  let phase: EndTurnPhase = "none";
  for (const line of frames) {
    if (isTopLevelFrame(line)) {
      phase = stepEndTurnPhase(phase, line, found);
    }
  }
  if (options.isEnd && phase !== "none") {
    found.push({ invariant: INVARIANT, subject: "stop_reason end_turn was emitted with no closing result" });
  }
  return found;
}

/** Checks a session-model trace for any `stop_reason: "end_turn"` emitted while a turn stays open. */
function endTurnViolations(trace: Trace, options: { readonly isEnd: boolean }): readonly Violation[] {
  return endTurnFrameViolations(framesOf(trace), options);
}

export { endTurnFrameViolations, endTurnViolations };
