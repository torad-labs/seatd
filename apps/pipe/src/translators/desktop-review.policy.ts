import { taskNotificationFrame, taskStartedFrame } from "../acp/acp-control-frames.policy.ts";
import type { FrameContext } from "../acp/acp-frames.policy.ts";
import { assistantFrame, toolResultBlockOf, toolResultFrame } from "../acp/acp-frames.policy.ts";
import { wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { assistantMessageOf } from "../acp/acp-message-events.policy.ts";
import type { Observation } from "../stream/operation.types.ts";
import { wireNames } from "../stream/operation-keys.policy.ts";
import { controlRequest } from "./desktop-wire.policy.ts";

function reviewFrame(context: FrameContext, event: Extract<Observation, { kind: "review" }>): JsonRecord {
  const { id } = event;
  const input = wireObject([
    ["session_id", context.sessionId],
    ["cwd", event.cwd],
    ["hook_event_name", "PreToolUse"],
    ["tool_name", event.name],
    ["tool_input", event.input],
    ["tool_use_id", event.call],
    ["agent_id", event.child],
  ]);
  return controlRequest(
    id,
    "hook_callback",
    wireObject([
      ["callback_id", event.callback],
      ["input", input],
      ["tool_use_id", event.call],
    ]),
  );
}

function taskFrame(
  context: FrameContext,
  event: Extract<Observation, { kind: "taskStarted" | "taskEnded" }>,
): JsonRecord {
  let taskType: "local_bash" | "local_agent" = "local_bash";
  if (event.category === "agent") {
    taskType = "local_agent";
  }
  const row = { taskId: event.task, toolUseId: event.call, taskType, isBackgrounded: true };
  if (event.kind === "taskStarted") {
    return taskStartedFrame(context, { ...row, description: event.description, subagentType: undefined });
  }
  if (event.outcome === undefined) {
    throw new Error("Missing task outcome");
  }
  return taskNotificationFrame(context, { ...row, status: event.outcome, summary: event.description });
}

function childFrame(
  context: FrameContext,
  event: Extract<Observation, { kind: "childMessage" }>,
): JsonRecord {
  const { contentBlock: entry, parent, child } = event;
  const uuid = context.uuid();
  if (entry.kind === "result") {
    return {
      ...toolResultFrame(context.sessionId, [toolResultBlockOf(entry.call, entry)], { uuid }),
      [wireNames.parentToolUseId]: parent,
      [wireNames.agentId]: child,
    };
  }
  let block: JsonRecord;
  if (entry.kind === "text") {
    block = { type: "text", text: entry.text };
  } else {
    block = { type: "tool_use", name: entry.name, input: entry.input, id: entry.call };
  }
  let selectedValue: string;
  if (entry.kind === "text") {
    selectedValue = entry.model;
  } else {
    selectedValue = "";
  }
  const message = assistantMessageOf({
    id: context.uuid(),
    model: selectedValue,
    content: [block],
    stopReason: null,
  });
  return {
    ...assistantFrame(context.sessionId, message, { uuid, parentToolUseId: parent }),
    [wireNames.agentId]: child,
  };
}

export { childFrame, reviewFrame, taskFrame };
