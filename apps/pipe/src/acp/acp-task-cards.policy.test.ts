import { expect, test } from "bun:test";
import { wireObject } from "./acp-json.policy.ts";
import { toolCardOf } from "./acp-tool-cards.policy.ts";

test("maps manage_task status to TaskOutput and leaves the rest under agy's name, execute kind included", () => {
  const statusCard = toolCardOf({
    name: "manage_task",
    title: "Check task",
    rawInput: wireObject([
      ["Action", "status"],
      ["TaskId", "conv-1/task-42"],
    ]),
  });
  expect(statusCard.name).toBe("TaskOutput");
  expect(statusCard.input).toEqual(wireObject([["task_id", "conv-1/task-42"]]));

  const listCard = toolCardOf({
    name: "manage_task",
    title: "List",
    rawInput: wireObject([["Action", "list"]]),
  });
  expect(listCard.name).toBe("manage_task");
  expect(listCard.input).toEqual(wireObject([["Action", "list"]]));

  const inputCard = toolCardOf({
    name: "manage_task",
    title: "Send input",
    kind: "execute",
    rawInput: wireObject([
      ["Action", "send_input"],
      ["TaskId", "conv-1/task-42"],
      ["Input", "y\n"],
    ]),
  });
  expect(inputCard.name).toBe("manage_task");

  const idLessCard = toolCardOf({
    name: "manage_task",
    title: "Check task",
    kind: "execute",
    rawInput: wireObject([["Action", "status"]]),
  });
  expect(idLessCard.name).toBe("manage_task");
});

test("maps manage_subagents list to ListAgents and only a single-id kill to TaskStop", () => {
  const listCard = toolCardOf({
    name: "manage_subagents",
    title: "List subagents",
    rawInput: wireObject([["Action", "list"]]),
  });
  expect(listCard.name).toBe("ListAgents");
  expect(listCard.input).toEqual({});

  const killCard = toolCardOf({
    name: "manage_subagents",
    title: "Kill subagent",
    rawInput: wireObject([
      ["Action", "kill"],
      ["ConversationIds", ["sub-1"]],
    ]),
  });
  expect(killCard.name).toBe("TaskStop");
  expect(killCard.input).toEqual(wireObject([["task_id", "sub-1"]]));

  const multiKillCard = toolCardOf({
    name: "manage_subagents",
    title: "Kill subagents",
    rawInput: wireObject([
      ["Action", "kill"],
      ["ConversationIds", ["sub-1", "sub-2"]],
    ]),
  });
  expect(multiKillCard.name).toBe("manage_subagents");

  const killAllCard = toolCardOf({
    name: "manage_subagents",
    title: "Kill all",
    kind: "execute",
    rawInput: wireObject([["Action", "kill_all"]]),
  });
  expect(killAllCard.name).toBe("manage_subagents");
});

test("leaves a subagent kill with a blank or non-text id under agy's name", () => {
  const blankPartnerCard = toolCardOf({
    name: "manage_subagents",
    title: "Kill subagents",
    rawInput: wireObject([
      ["Action", "kill"],
      ["ConversationIds", ["sub-1", ""]],
    ]),
  });
  expect(blankPartnerCard.name).toBe("manage_subagents");

  const numericId = 7;
  const numericCard = toolCardOf({
    name: "manage_subagents",
    title: "Kill subagent",
    rawInput: wireObject([
      ["Action", "kill"],
      ["ConversationIds", [numericId]],
    ]),
  });
  expect(numericCard.name).toBe("manage_subagents");
});

test("leaves schedule under agy's name so no Desktop loop or cron state is armed", () => {
  const timerSeconds = 180;
  const timerInput = wireObject([
    ["DurationSeconds", timerSeconds],
    ["Prompt", "Check on the build"],
    ["TimerCondition", "any"],
  ]);
  const timerCard = toolCardOf({ name: "schedule", title: "Timer", kind: "execute", rawInput: timerInput });
  expect(timerCard.name).toBe("schedule");
  expect(timerCard.input).toEqual(timerInput);

  const cronCard = toolCardOf({
    name: "schedule",
    title: "Cron",
    rawInput: wireObject([
      ["CronExpression", "*/3 * * * *"],
      ["Prompt", "Check the swarm for a stall"],
      ["IsDaemon", true],
    ]),
  });
  expect(cronCard.name).toBe("schedule");
});

test("maps send_message to SendMessage with recipient and message verbatim", () => {
  const card = toolCardOf({
    name: "send_message",
    title: "Report back",
    rawInput: wireObject([
      ["Recipient", "8fc68be7-5eb4-4c11-a7b7-eaf6315aac9a"],
      ["Message", "Done: all tests pass."],
    ]),
  });
  expect(card.name).toBe("SendMessage");
  expect(card.input).toEqual(
    wireObject([
      ["to", "8fc68be7-5eb4-4c11-a7b7-eaf6315aac9a"],
      ["message", "Done: all tests pass."],
    ]),
  );

  const incompleteCard = toolCardOf({
    name: "send_message",
    title: "No message",
    kind: "execute",
    rawInput: wireObject([["Recipient", "sub-1"]]),
  });
  expect(incompleteCard.name).toBe("send_message");
});

test("never lets the MCP or delegation heuristics claim a task tool on stray fields", () => {
  const timerSeconds = 180;
  const roledTimer = toolCardOf({
    name: "schedule",
    title: "Timer",
    rawInput: wireObject([
      ["DurationSeconds", timerSeconds],
      ["Prompt", "timer"],
      ["Role", "reviewer"],
    ]),
  });
  expect(roledTimer.name).toBe("schedule");
  expect(roledTimer.trackedTask).toBeUndefined();

  const serverTimer = toolCardOf({
    name: "schedule",
    title: "Timer",
    rawInput: wireObject([
      ["ServerName", "repo"],
      ["ToolName", "query"],
      ["Prompt", "timer"],
    ]),
  });
  expect(serverTimer.name).toBe("schedule");

  const statusCard = toolCardOf({
    name: "manage_task",
    title: "Check task",
    rawInput: wireObject([
      ["Action", "status"],
      ["TaskId", "conv-1/task-42"],
      ["Role", "reviewer"],
      ["ServerName", "repo"],
    ]),
  });
  expect(statusCard.name).toBe("TaskOutput");
  expect(statusCard.input).toEqual(wireObject([["task_id", "conv-1/task-42"]]));
});
