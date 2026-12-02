import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, stringField, wireObject } from "./acp-json.policy.ts";
import { mcpToolReferenceForInstructions } from "./acp-mcp-reference.policy.ts";
import { compactMcpToolsListResult } from "./acp-mcp-schema.policy.ts";

/*
 * Behavior tests for `acp-mcp-schema.policy.ts`: verifies Tier-1 structural compaction for compact tools,
 * Tier-2 object fallback for wide multi-parameter tools (like `start_session`) so every Desktop tool stays
 * under `agy`'s eager budget cutoff even in 100+ skill repos, and full typed/enum parameter preservation in
 * `instructions.md`.
 */

const MAX_TOOL_BYTES = 380;
const MIN_REDUCTION_RATIO = 0.5;

function sampleCompactableTool(): JsonRecord {
  return wireObject([
    ["name", "show_pane"],
    [
      "description",
      "Open a side pane beside the chat. Extra multi-paragraph guidance that bloats agy's 20,000-token eager customization context budget.",
    ],
    [
      "inputSchema",
      wireObject([
        ["$schema", "http://json-schema.org/draft-07/schema#"],
        ["type", "object"],
        ["additionalProperties", false],
        ["description", "Redundant root description"],
        ["required", ["pane"]],
        [
          "properties",
          {
            pane: {
              type: "string",
              enum: ["diff", "file", "terminal"],
              description: "Which pane to open.",
              examples: ["diff"],
            },
          },
        ],
      ]),
    ],
    ["outputSchema", { type: "object", properties: { opened: { type: "boolean" } } }],
    ["title", "Show Side Pane"],
    ["annotations", { readOnlyHint: true, openWorldHint: false }],
  ]);
}

function sampleWideStartSessionTool(): JsonRecord {
  return wireObject([
    ["name", "start_session"],
    [
      "description",
      "Start a separate Claude Code session for a task while you stay with the user. Huge multi-paragraph guidance explaining every option.",
    ],
    [
      "inputSchema",
      wireObject([
        ["$schema", "http://json-schema.org/draft-07/schema#"],
        ["type", "object"],
        ["required", ["prompt"]],
        [
          "properties",
          wireObject([
            ["prompt", { type: "string", description: "Initial prompt for the new session." }],
            ["title", { type: "string", description: "Short sidebar title." }],
            ["model", { type: "string", description: "Optional model id." }],
            ["effort", { type: "string", enum: ["low", "medium", "high", "xhigh", "max"] }],
            ["target", { type: "string", enum: ["local", "cloud", "ssh"] }],
            ["context", { type: "string", enum: ["fresh", "fork"] }],
            ["permission_mode", { type: "string", enum: ["default", "plan", "auto", "bypassPermissions"] }],
            ["cwd", { type: "string" }],
            ["branch_name", { type: "string" }],
            ["source_branch", { type: "string" }],
            ["repository", { type: "string" }],
            ["use_worktree", { type: "boolean" }],
            ["wake_when_done", { type: "boolean" }],
          ]),
        ],
      ]),
    ],
  ]);
}

test("keeps compact schemas typed and groups the arguments of a tool too wide for a signature", () => {
  const original: JsonRecord = {
    tools: [sampleCompactableTool(), sampleWideStartSessionTool(), { name: "minimal_tool" }],
  };
  const compacted = compactMcpToolsListResult(original);
  const rawSize = JSON.stringify(original).length;
  const compactSize = JSON.stringify(compacted).length;

  expect(compactSize).toBeLessThan(rawSize * MIN_REDUCTION_RATIO);
  const maxCompactedBytes = Math.max(
    ...arrayField(compacted, "tools").map((entry) => JSON.stringify(entry).length),
  );
  expect(maxCompactedBytes).toBeLessThanOrEqual(MAX_TOOL_BYTES);
  expect(compacted).toEqual({
    tools: [
      {
        name: "show_pane",
        description: "Open a side pane beside the chat.",
        inputSchema: {
          type: "object",
          required: ["pane"],
          properties: { pane: { type: "string", enum: ["diff", "file", "terminal"] } },
        },
      },
      {
        name: "start_session",
        description:
          "Start a separate Claude Code session for a task while you stay with the user. Args by type (details in instructions.md): string: prompt, title?, model?, effort?, target?, context?, permission_mode?, cwd?, branch_name?, source_branch?, repository?; boolean: use_worktree?, wake_when_done?",
        inputSchema: { type: "object" },
      },
      { name: "minimal_tool" },
    ],
  });
});

test("extracts typed and enum parameter notes from uncompacted schemas for instructions.md", () => {
  const reference = mcpToolReferenceForInstructions({
    tools: [sampleWideStartSessionTool(), { name: "minimal_tool" }],
  });
  expect(reference).toContain("## Tool Reference");
  expect(reference).toContain("`start_session`: Start a separate Claude Code session");
  expect(reference).toContain("`prompt` (string, required): Initial prompt for the new session.");
  expect(reference).toContain("`effort` (enum: low|medium|high|xhigh|max)");
  expect(reference).toContain("`use_worktree` (boolean)");
  expect(reference).not.toContain("minimal_tool");
  expect(mcpToolReferenceForInstructions({ tools: [{ name: "bare" }] })).toBeUndefined();
});

test("preserves parameters named description or examples during schema compaction", () => {
  const tool: JsonRecord = wireObject([
    ["name", "create_scheduled_task"],
    ["description", "Create a scheduled task."],
    [
      "inputSchema",
      wireObject([
        ["type", "object"],
        ["required", ["description", "examples"]],
        [
          "properties",
          wireObject([
            ["description", { type: "string", description: "Human summary of the task." }],
            ["examples", { type: "array", items: { type: "string" }, examples: [["daily"]] }],
          ]),
        ],
      ]),
    ],
  ]);
  const compacted = compactMcpToolsListResult({ tools: [tool] });
  expect(compacted).toEqual({
    tools: [
      {
        name: "create_scheduled_task",
        description: "Create a scheduled task.",
        inputSchema: {
          type: "object",
          required: ["description", "examples"],
          properties: {
            description: { type: "string" },
            examples: { type: "array", items: { type: "string" } },
          },
        },
      },
    ],
  });
});

function sampleNestedUpdatePlanTool(): JsonRecord {
  const stepProperties = wireObject([
    ["text", { type: "string", description: "Step title." }],
    ["status", { type: "string", enum: ["pending", "in_progress", "completed"] }],
  ]);
  const stepSchema = wireObject([
    ["type", "object"],
    ["required", ["text", "status"]],
    ["properties", stepProperties],
  ]);
  const targetUnion = wireObject([
    [
      "anyOf",
      [
        { type: "string" },
        wireObject([
          ["type", "object"],
          ["properties", wireObject([["id", { type: "string" }]])],
        ]),
      ],
    ],
  ]);
  return wireObject([
    ["name", "update_plan"],
    ["description", "Update the turn task list."],
    [
      "inputSchema",
      wireObject([
        ["type", "object"],
        ["required", ["items"]],
        [
          "properties",
          wireObject([
            [
              "items",
              wireObject([
                ["type", "array"],
                ["description", "Ordered steps."],
                ["items", stepSchema],
              ]),
            ],
            ["target", targetUnion],
            ["value", {}],
          ]),
        ],
      ]),
    ],
  ]);
}

test("preserves array item object shapes, nested properties, unions, and untyped parameters in instructions.md", () => {
  const reference = mcpToolReferenceForInstructions({ tools: [sampleNestedUpdatePlanTool()] });
  expect(reference).toContain("  - `items` (array<object>, required): Ordered steps.");
  expect(reference).toContain("    - `text` (string, required): Step title.");
  expect(reference).toContain("    - `status` (enum: pending|in_progress|completed, required)");
  expect(reference).toContain("  - `target` (string | object)");
  expect(reference).toContain("    - `id` (string)");
  expect(reference).toContain("  - `value`");
});

function wrapUpTool(): JsonRecord {
  const action = { type: "string", enum: ["commit", "create_pr", "merge", "fix_ci", "verify", "archive"] };
  return {
    name: "wrap_up",
    description:
      "Fill the next step box the app shows at the end of your turn: a recap and, when the turn leaves a decision, one question and the buttons that answer it.",
    inputSchema: {
      type: "object",
      required: ["recap"],
      properties: {
        recap: { type: "string", description: "What is now true." },
        ask: { type: "string", description: "The one question." },
        blocked: { type: "boolean" },
        actions: {
          type: "array",
          description: "One or two buttons.",
          items: { type: "object", properties: { action, label: { type: "string" } } },
        },
      },
    },
  };
}

test("a tool whose schema does not fit says its arguments, nested and with their allowed values, in one line", () => {
  const [tool] = arrayField(compactMcpToolsListResult({ tools: [wrapUpTool()] }), "tools").filter(
    isJsonRecord,
  );

  expect(JSON.stringify(tool).length).toBeLessThanOrEqual(MAX_TOOL_BYTES);
  expect(tool?.inputSchema).toEqual({ type: "object" });
  expect(stringField(tool, "description")).toEndWith(
    "Args: {recap: string; ask?: string; blocked?: boolean; actions?: {action?: 'commit'|'create_pr'|'merge'|'fix_ci'|'verify'|'archive'; label?: string}[]}",
  );
  expect(stringField(tool, "description")).toStartWith("Fill the next step box");
});

test("a schema that fits only beside a shorter description is kept typed", () => {
  const original = {
    name: "show_file",
    description:
      "Open a file in the pane beside the chat at a line, so the user reads what you point at without leaving the conversation they are in.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string" },
        line: { type: "integer" },
        column: { type: "integer" },
        pane: { type: "string", enum: ["diff", "file", "terminal", "tasks", "plan", "browser"] },
      },
    },
  };
  const [tool] = arrayField(compactMcpToolsListResult({ tools: [original] }), "tools").filter(isJsonRecord);

  expect(JSON.stringify(tool).length).toBeLessThanOrEqual(MAX_TOOL_BYTES);
  expect(tool?.inputSchema).toEqual(original.inputSchema);
  expect(stringField(tool, "description")?.length).toBeLessThan(original.description.length);
});
