import { wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { desktopAnswerOf } from "./check-desktop-tools.policy.ts";
import type { Observation } from "./check-timeline.types.ts";

/* What a translator asks of the check's stand-in Desktop as an agent starts a session, each request with its answer. */

/** A request of the translator's: Desktop's hook, a call of `start_session`, or a permission card, by tool-use id. */
interface Asked {
  readonly kind: "hook" | "call" | "card";
  readonly id?: string;
}

function requestOf({ kind, id }: Asked): JsonRecord {
  if (kind === "hook") {
    return wireObject([
      ["subtype", "hook_callback"],
      ["tool_use_id", id],
    ]);
  }
  if (kind === "card") {
    return wireObject([
      ["subtype", "can_use_tool"],
      ["tool_name", "mcp__ccd_session__start_session"],
      ["tool_use_id", id],
      ["input", { cwd: "/tmp" }],
    ]);
  }
  const params = wireObject([
    ["name", "start_session"],
    ["arguments", { cwd: "/tmp" }],
    ["_meta", wireObject([["claudecode/toolUseId", id]])],
  ]);
  return {
    subtype: "mcp_message",
    message: { jsonrpc: "2.0", id: 7, method: "tools/call", params },
  };
}

/** The timeline of the requests, in order from `at` on, each answered by the stand-in as it comes. */
function askedOfDesktop(at: number, requests: readonly Asked[]): readonly Observation[] {
  const seen: Observation[] = [];
  for (const [place, asked] of requests.entries()) {
    const record = wireObject([
      ["type", "control_request"],
      ["request_id", `r-${place}`],
      ["request", requestOf(asked)],
    ]);
    seen.push({ at: at + place, source: "desktopOut", record });
    seen.push({ at: at + place, source: "desktopIn", record: desktopAnswerOf(seen, record) });
  }
  return seen;
}

export type { Asked };
export { askedOfDesktop };
