import { wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { CardChoice } from "./check-card.policy.ts";
import { desktopAnswerOf } from "./check-desktop-tools.policy.ts";
import type { Observation } from "./check-timeline.types.ts";

/*
 * What a translator asks of the check's stand-in Desktop, each request with its answer: as an agent starts a session,
 * and as a change of model waits for the agent's work.
 */

/**
 * A request of the translator's: Desktop's hook, a call of `start_session`, or a permission card, by tool-use id; or
 * the card of a change that waits, with the labels of its choices.
 */
interface Asked {
  readonly kind: "hook" | "call" | "card" | "change";
  readonly id?: string;
  readonly labels?: readonly string[];
}

const CHANGE_QUESTION = "model m-2 is applied once Gemini has finished sleep 45. What should happen?";

function requestOf({ kind, id, labels }: Asked): JsonRecord {
  if (kind === "hook") {
    return wireObject([
      ["subtype", "hook_callback"],
      ["tool_use_id", id],
    ]);
  }
  if (kind === "change") {
    const options = (labels ?? []).map((label) => ({ label, description: "" }));
    const questions = [{ question: CHANGE_QUESTION, header: "Change", options, multiSelect: false }];
    return wireObject([
      ["subtype", "can_use_tool"],
      ["tool_name", "AskUserQuestion"],
      ["input", { questions }],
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

/**
 * The timeline of the requests, in order from `at` on, each answered by the stand-in as it comes, as a person of
 * `choice` answers the card of a change; a card they leave open has no answer.
 */
function askedOfDesktop(at: number, requests: readonly Asked[], choice?: CardChoice): readonly Observation[] {
  const seen: Observation[] = [];
  for (const [place, asked] of requests.entries()) {
    const record = wireObject([
      ["type", "control_request"],
      ["request_id", `r-${place}`],
      ["request", requestOf(asked)],
    ]);
    seen.push({ at: at + place, source: "desktopOut", record });
    const answer = desktopAnswerOf(seen, { record, choice });
    if (answer !== undefined) {
      seen.push({ at: at + place, source: "desktopIn", record: answer });
    }
  }
  return seen;
}

export type { Asked };
export { askedOfDesktop };
