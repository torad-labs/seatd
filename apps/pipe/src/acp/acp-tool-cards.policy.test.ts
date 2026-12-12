import { expect, test } from "bun:test";
import { toolResultTextOf } from "./acp-control.policy.ts";
import { wireObject } from "./acp-json.policy.ts";
import { toolCardOf } from "./acp-tool-cards.policy.ts";

test("translates invoke_subagent into Claude's Task tool with local_agent tracking", () => {
  const card = toolCardOf({
    toolCallId: "call-sub-1",
    name: "invoke_subagent",
    title: "Explore repository",
    kind: "other",
    rawInput: wireObject([
      ["Prompt", "Inspect apps/cli/src/pipe"],
      ["Role", "Codebase Researcher"],
      ["TypeName", "research"],
    ]),
  });
  expect(card).toEqual({
    name: "Task",
    input: wireObject([
      ["description", "Codebase Researcher"],
      ["prompt", "Inspect apps/cli/src/pipe"],
      ["subagent_type", "research"],
      ["run_in_background", true],
    ]),
    title: "Codebase Researcher",
    trackedTask: {
      taskType: "local_agent",
      description: "Codebase Researcher",
      subagentType: "research",
      isBackgrounded: true,
    },
  });
  expect(JSON.stringify(card)).not.toContain("invoke_subagent");
});

test("maps call_mcp_tool to Desktop's mcp__<server>__<tool> action card", () => {
  const card = toolCardOf({
    toolCallId: "call-mcp-1",
    name: "call_mcp_tool",
    title: "Start linked session",
    rawInput: wireObject([
      ["ServerName", "ccd_session"],
      ["ToolName", "start_session"],
      ["Arguments", { title: "Audit", prompt: "Inspect logs" }],
    ]),
  });
  expect(card).toEqual({
    name: "mcp__ccd_session__start_session",
    input: { title: "Audit", prompt: "Inspect logs" },
    title: "Start linked session",
    trackedTask: undefined,
    mcpServerName: "ccd_session",
  });
});

test("maps run_command (foreground & daemon) to Bash with local_bash tracking and kills to TaskStop", () => {
  const daemonCard = toolCardOf({
    toolCallId: "call-bash-1",
    name: "run_command",
    title: "Dev server",
    rawInput: wireObject([
      ["CommandLine", "bun run dev"],
      ["IsDaemon", true],
    ]),
  });
  expect(daemonCard.name).toBe("Bash");
  expect(daemonCard.trackedTask).toEqual({
    taskType: "local_bash",
    description: "Dev server",
    subagentType: undefined,
    isBackgrounded: true,
    command: "bun run dev",
  });

  const stopCard = toolCardOf({
    toolCallId: "call-stop-1",
    name: "manage_task",
    title: "Stop task",
    rawInput: wireObject([
      ["Action", "kill"],
      ["TaskId", "task-42"],
    ]),
  });
  expect(stopCard.name).toBe("TaskStop");
  expect(stopCard.input).toEqual(wireObject([["task_id", "task-42"]]));
});

test("maps file, search, glob, web, and standard ACP tool kinds", () => {
  expect(
    toolCardOf({ name: "find_by_name", title: "Find", rawInput: wireObject([["Pattern", "*.ts"]]) }).name,
  ).toBe("Glob");
  expect(toolCardOf({ name: "search_web", title: "Search", rawInput: { query: "bun serve" } }).name).toBe(
    "WebSearch",
  );
  expect(
    toolCardOf({
      kind: "edit",
      title: "Create file",
      content: [{ type: "diff", path: "/tmp/a.ts", newText: "export {};" }],
    }).name,
  ).toBe("Write");
  expect(
    toolCardOf({
      kind: "edit",
      title: "Patch file",
      content: [{ type: "diff", path: "/tmp/a.ts", oldText: "a", newText: "b" }],
    }).name,
  ).toBe("Edit");
  expect(toolCardOf({ kind: "read", title: "Read", locations: [{ path: "/tmp/a.ts" }] }).name).toBe("Read");
  expect(toolCardOf({ kind: "search", title: "Search", rawInput: { pattern: "foo" } }).name).toBe("Grep");
  expect(toolCardOf({ kind: "fetch", title: "Fetch", rawInput: { url: "https://example.com" } }).name).toBe(
    "WebFetch",
  );
});

test("extracts text from ACP content blocks, diffs, and rawOutput", () => {
  expect(
    toolResultTextOf({
      content: [
        { type: "content", content: { type: "text", text: "first" } },
        { type: "diff", path: "/tmp/file.ts" },
      ],
    }),
  ).toBe("first\nUpdated /tmp/file.ts");
  expect(toolResultTextOf({ rawOutput: "done" })).toBe("done");
});
