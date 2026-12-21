import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { callFactsOf } from "./acp-permission-call.policy.ts";

/*
 * What Desktop's permission rules read of `agy`'s call (#135): every place it names, wherever it names it, and its
 * command only when its words join back unchanged.
 */

test("a call's places come from every place it names, not from its title", () => {
  const call: JsonRecord = {
    toolCallId: "t",
    title: "/work/proj/harmless",
    locations: [{ path: "/work/proj/a" }],
    content: [{ type: "diff", path: "/work/proj/b", oldText: "x", newText: "/etc/not-a-path" }],
    rawInput: wireObject([
      ["AbsolutePath", "/etc/c"],
      ["TargetFile", "/etc/d"],
      ["Content", "/etc/text"],
      ["command", ["git", "status"]],
    ]),
  };
  const facts = callFactsOf("Edit", call);
  expect([...facts.paths].sort()).toEqual(["/etc/c", "/etc/d", "/work/proj/a", "/work/proj/b"]);
  expect(facts.command).toBe("git status");
  expect(callFactsOf("Bash", { rawInput: { command: ["git", "status; rm"] } }).command).toBeUndefined();
});
