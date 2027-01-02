import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import type { QueuedOrigin, QueuedUserAction } from "./acp-turn-steer.types.ts";

/*
 * Whether a queued user message is a turn the user typed. A line with no `origin`, or a `human` one, is typed; a peer
 * message (`origin.kind` "peer") or any other internal kind is not, so typed-only behavior such as `/name` skill
 * expansion leaves it as sent.
 */

/** The origin a stdin user line carries; an origin without a string `kind` is kept as not typed. */
function queuedOriginOf(line: JsonRecord): QueuedOrigin | undefined {
  const origin = recordField(line, "origin");
  if (origin === undefined) {
    return undefined;
  }
  return { kind: stringField(origin, "kind") ?? "unknown" };
}

function isTypedTurn(entry: Pick<QueuedUserAction, "origin">): boolean {
  return entry.origin === undefined || entry.origin.kind === "human";
}

function isPriorityNow({ line, origin }: Pick<QueuedUserAction, "line" | "origin">): boolean {
  return origin?.kind !== "peer" && line.priority === "now";
}

export { isPriorityNow, isTypedTurn, queuedOriginOf };
