import { expect, test } from "bun:test";
import type { JsonRecord, ToolCard } from "../acp/acp.types.ts";
import { wireObject } from "../acp/acp-json.policy.ts";
import { toolCardOf } from "../acp/acp-tool-cards.policy.ts";
import { itemShownOf } from "./codex-items.policy.ts";

/* A step of Codex's as the card Desktop draws. The step's fields are codex-cli 0.170.0's `ThreadItem`. */

function cardOf(entry: JsonRecord): ToolCard | undefined {
  const shown = itemShownOf(entry);
  if (shown.kind !== "card") {
    return undefined;
  }
  return toolCardOf(shown.cardOf("step-1", entry));
}

function fileChange(kind: JsonRecord, diff: string): JsonRecord {
  const changes = [{ path: "/work/a.ts", kind, diff }];
  return { type: "fileChange", id: "step-1", status: "inProgress", changes };
}

test("a file Codex creates is drawn as written, and one it changes as edited", () => {
  expect(cardOf(fileChange({ type: "add" }, "export {};\n"))).toMatchObject({
    name: "Write",
    input: wireObject([
      ["file_path", "/work/a.ts"],
      ["content", "export {};\n"],
    ]),
  });
  const moved = wireObject([
    ["type", "update"],
    ["move_path", null],
  ]);
  expect(cardOf(fileChange(moved, "@@ -1 +1 @@"))).toMatchObject({ name: "Edit" });
});
