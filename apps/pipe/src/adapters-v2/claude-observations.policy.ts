import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { turnReadingOf } from "../pipe/pipe-fleet-usage.policy.ts";
import type { Evidence } from "./pipe-evidence.service.ts";

function usageOf(source: Evidence, frame: Fields, end: AdapterFact): AdapterFact[] {
  const { tokens, current, contextTokens } = turnReadingOf(frame, { isNative: true, canMeterUsage: true });
  const facts: AdapterFact[] = [];
  const parents = [end.id];
  if (tokens !== undefined) {
    facts.push(
      source.fact(
        "usage",
        {
          quantity: tokens,
          unit: "tokens",
          measurement: "tokens",
          scope: end.payload.turn,
          mode: "incremental",
          provenance: "result.usage",
        },
        { parents },
      ),
    );
  }
  if (current !== undefined) {
    facts.push(
      source.fact(
        "usage",
        {
          quantity: current.total,
          unit: "USD",
          measurement: "spend",
          scope: current.session,
          mode: "cumulative",
          provenance: "result.total_cost_usd",
        },
        { parents },
      ),
    );
  }
  if (contextTokens !== undefined) {
    facts.push(
      source.fact(
        "usage",
        {
          quantity: contextTokens,
          unit: "tokens",
          measurement: "context",
          scope: end.payload.turn,
          mode: "snapshot",
          provenance: "seatd_context_tokens",
        },
        { parents },
      ),
    );
  }
  return facts;
}
function assistantText(previous: string, message: unknown): string {
  if (!(isObject(message) && Array.isArray(message.content))) {
    return previous;
  }
  let text = previous;
  for (const block of message.content.filter(isObject)) {
    if (block.type === "tool_use") {
      text = "";
    }
    if (block.type === "text" && typeof block.text === "string") {
      text += block.text;
    }
  }
  return text;
}
function taskOf(
  source: Evidence,
  frame: Fields,
  options: { tasks: Map<string, AdapterFact>; owner: string; parent: string },
): AdapterFact[] {
  const native = frame.task_id;
  if (!isName(native)) {
    return [];
  }
  const task = `${source.generation}:task:${native}`;
  const { tasks, owner, parent } = options;
  const start = tasks.get(native);
  if (frame.subtype === "task_started" && start === undefined) {
    let kind = "background";
    if (frame.task_type === "local_agent") {
      kind = "subagent";
    }
    const fact = source.fact("taskStarted", { task, owner, parent, kind });
    tasks.set(native, fact);
    return [fact];
  }
  if (frame.subtype !== "task_notification" || start === undefined) {
    return [];
  }
  const statuses = new Map([
    ["completed", "succeeded"],
    ["failed", "failed"],
    ["stopped", "stopped"],
  ]);
  const status = statuses.get(String(frame.status));
  if (status === undefined) {
    return [];
  }
  tasks.delete(native);
  return [source.fact("taskEnded", { task, status }, { parents: [start.id] })];
}

/** Final assistant blocks supersede their deltas. A tool starts a new reply segment. */
function streamText(active: { text: string; partial: string }, event: unknown): void {
  if (!isObject(event)) {
    return;
  }
  if (
    event.type === "content_block_start" &&
    isObject(event.content_block) &&
    event.content_block.type === "tool_use"
  ) {
    active.text = "";
    active.partial = "";
  }
  if (
    event.type === "content_block_delta" &&
    isObject(event.delta) &&
    event.delta.type === "text_delta" &&
    typeof event.delta.text === "string"
  ) {
    active.partial += event.delta.text;
  }
}

export { assistantText, streamText, taskOf, usageOf };
