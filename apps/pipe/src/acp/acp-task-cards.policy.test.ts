import { expect, test } from "bun:test";
import { wireObject } from "./acp-json.policy.ts";
import { toolCardOf } from "./acp-tool-cards.policy.ts";

test("only a status lookup with an id becomes TaskOutput, even amid stray delegation fields", () => {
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

  const kill = (ids: (string | number)[]): ReturnType<typeof toolCardOf> =>
    toolCardOf({
      name: "manage_subagents",
      title: "Kill subagents",
      rawInput: wireObject([
        ["Action", "kill"],
        ["ConversationIds", ids],
      ]),
    });

  const single = kill(["sub-1"]);
  expect(single.name).toBe("TaskStop");
  expect(single.input).toEqual(wireObject([["task_id", "sub-1"]]));
  expect(kill(["sub-1", "sub-2"]).name).toBe("manage_subagents");
  expect(kill(["sub-1", ""]).name).toBe("manage_subagents");
  expect(kill([""]).name).toBe("manage_subagents");
  const numericId = 7;
  expect(kill([numericId]).name).toBe("manage_subagents");
  const killAllCard = toolCardOf({
    name: "manage_subagents",
    title: "Kill all",
    kind: "execute",
    rawInput: wireObject([["Action", "kill_all"]]),
  });
  expect(killAllCard.name).toBe("manage_subagents");
});

test("leaves schedule under agy's name so no Desktop loop or cron state is armed", () => {
  const timerSeconds = 180;
  const timerInput = wireObject([
    ["DurationSeconds", timerSeconds],
    ["Prompt", "Check on the build"],
    ["TimerCondition", "any"],
    ["Role", "reviewer"],
  ]);
  const timerCard = toolCardOf({ name: "schedule", title: "Timer", kind: "execute", rawInput: timerInput });
  expect(timerCard.name).toBe("schedule");
  expect(timerCard.input).toEqual(timerInput);
  expect(timerCard.trackedTask).toBeUndefined();

  const cronCard = toolCardOf({
    name: "schedule",
    title: "Cron",
    rawInput: wireObject([
      ["CronExpression", "*/3 * * * *"],
      ["Prompt", "Check the swarm for a stall"],
      ["IsDaemon", true],
      ["ServerName", "repo"],
      ["ToolName", "query"],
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
