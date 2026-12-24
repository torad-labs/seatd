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

test("maps file, search, glob, web, and the standard tool kinds", () => {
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

test("extracts text from content blocks, diffs, and rawOutput", () => {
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

test("a call that makes several edits in one file shows every one of them on its card", () => {
  const card = toolCardOf({
    name: "edit_file",
    title: "Edit a.ts",
    rawInput: wireObject([
      ["Path", "/tmp/a.ts"],
      [
        "Edits",
        [
          wireObject([
            ["Target", "one"],
            ["Replacement", "1"],
          ]),
          wireObject([
            ["Target", "two"],
            ["Replacement", "2"],
          ]),
        ],
      ],
    ]),
  });
  expect(card.name).toBe("Edit");
  expect(card.input).toEqual(
    wireObject([
      ["file_path", "/tmp/a.ts"],
      ["old_string", "one\n…\ntwo"],
      ["new_string", "1\n…\n2"],
    ]),
  );
});
