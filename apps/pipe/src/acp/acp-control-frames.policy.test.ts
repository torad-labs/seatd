import { expect, test } from "bun:test";
import type { ToolCard } from "./acp.types.ts";
import { canUseToolRequest } from "./acp-control-frames.policy.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";

const CARD: ToolCard = { name: "run_command", input: { command: "ls" }, title: "ls", trackedTask: undefined };

test("a call a rule asks about is put to Desktop as that rule's ask, naming the tool the rule matched", () => {
  const frame = canUseToolRequest("q-1", {
    toolUseId: "call-1",
    card: CARD,
    isRuleAsk: true,
    isServerPolicyAskOnly: true,
  });
  expect(recordField(frame, "request")).toEqual(
    wireObject([
      ["subtype", "can_use_tool"],
      ["tool_name", "run_command"],
      ["input", { command: "ls" }],
      ["tool_use_id", "call-1"],
      ["title", "ls"],
      ["display_name", "run_command"],
      ["server_policy_ask_only", false],
      ["ask_only_false_cause", "other"],
      ["decision_reason_type", "rule"],
      [
        "matched_ask_rule",
        wireObject([
          ["source", "flagSettings"],
          ["tool_name", "run_command"],
        ]),
      ],
    ]),
  );
});
