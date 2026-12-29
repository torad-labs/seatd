import { expect, test } from "bun:test";
import type { JsonRecord } from "../acp/acp.types.ts";
import { arrayField, isJsonRecord, recordField, wireObject } from "../acp/acp-json.policy.ts";
import { withDesktopToolSchemas, withMcpServerInstructions } from "./codex-mcp-reshape.policy.ts";

/*
 * What the Codex translator has the shared bridge answer of Desktop's servers (`codex-mcp-reshape.policy.ts`):
 * `scope` required on `update_plan`, and server instructions that name the tools when Desktop gave none.
 */

/** A file and a tool `agy` has and Codex does not. */
const NOT_CODEX = /instructions\.md|schema file|call_mcp_tool/u;

function updatePlanManifest(): JsonRecord {
  return {
    tools: [
      wireObject([
        ["name", "update_plan"],
        ["description", "Keep the task list the app shows under your latest message while you work."],
        [
          "inputSchema",
          wireObject([
            ["type", "object"],
            [
              "properties",
              wireObject([
                ["scope", { type: "string", enum: ["first_task", "continuation", "new_task"] }],
                [
                  "items",
                  wireObject([
                    ["type", "array"],
                    [
                      "items",
                      wireObject([
                        ["type", "object"],
                        ["required", ["content", "status"]],
                        [
                          "properties",
                          wireObject([
                            ["content", { type: "string" }],
                            ["status", { type: "string", enum: ["pending", "in_progress", "completed"] }],
                            ["session", { type: "string" }],
                          ]),
                        ],
                      ]),
                    ],
                  ]),
                ],
                ["advance", { type: "boolean" }],
                ["done", { type: "array", items: { type: "integer", exclusiveMinimum: 0 } }],
                ["start", { type: "integer", exclusiveMinimum: 0 }],
              ]),
            ],
          ]),
        ],
      ]),
    ],
  };
}

test("makes scope required in ccd_turn update_plan before the list is compacted", () => {
  const normalized = withDesktopToolSchemas("ccd_turn", updatePlanManifest());
  const [tool] = arrayField(normalized, "tools").filter(isJsonRecord);
  const schema = recordField(tool, "inputSchema");
  expect(arrayField(schema, "required")).toEqual(["scope"]);
  expect(recordField(schema, "properties")).toBeDefined();
});

test("only missing instructions use a built-in guide or synthesized tool list", () => {
  const unidentified = { toolsListResult: { tools: [{ name: "update_plan" }] }, extraNote: undefined };
  const turn = withMcpServerInstructions("ccd_turn", { protocolVersion: "2025-11-25" }, unidentified);
  expect(turn.instructions).toStartWith("Turn UI: `update_plan` for multi-step task checklists");
  const browser = withMcpServerInstructions(
    "Claude Browser",
    { protocolVersion: "2025-11-25" },
    unidentified,
  );
  expect(browser.instructions).toStartWith("Built-in browser & preview pane");
  const none = { toolsListResult: undefined, extraNote: undefined };
  const custom = withMcpServerInstructions(
    "custom_desktop_tool",
    { protocolVersion: "2025-11-25" },
    { toolsListResult: { tools: [{ name: "ping" }] }, extraNote: undefined },
  );
  expect(custom.instructions).toContain("custom_desktop_tool");
  expect(custom.instructions).toContain("ping");
  for (const name of ["ccd_session", "ccd_session_mgmt", "custom_desktop_tool"]) {
    const { instructions } = withMcpServerInstructions(name, {}, none);
    expect(instructions, name).not.toMatch(NOT_CODEX);
  }

  const preserved = withMcpServerInstructions(
    "ccd_turn",
    { protocolVersion: "2025-11-25", instructions: "Keep Desktop's own instructions verbatim." },
    none,
  );
  expect(preserved.instructions).toBe("Keep Desktop's own instructions verbatim.");

  const noted = withMcpServerInstructions(
    "ccd_session",
    { protocolVersion: "2025-11-25", instructions: "Desktop's text." },
    { toolsListResult: undefined, extraNote: "Live Gateway Model IDs: `claude-opus-5-5`." },
  );
  expect(noted.instructions).toBe("Desktop's text.\n\nLive Gateway Model IDs: `claude-opus-5-5`.");
});
