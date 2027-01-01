import { taskNotificationFrame, taskStartedFrame } from "../acp/acp-control-frames.policy.ts";
import type { FrameContext } from "../acp/acp-frames.policy.ts";
import {
  assistantFrame,
  streamEventFrame,
  toolResultBlockOf,
  toolResultFrame,
} from "../acp/acp-frames.policy.ts";
import { wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import {
  assistantMessageOf,
  blockDeltaEvent,
  blockStartEvent,
  blockStopEvent,
  messageEndEvents,
  messageStartEvent,
  writtenBlockOf,
} from "../acp/acp-message-events.policy.ts";
import { toolCardOf } from "../acp/acp-tool-cards.policy.ts";
import type { Observation, WorkBlock } from "../stream/operation.types.ts";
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

/** Something AGY said or did, as the message of it. `parent` is the call that began the agent it is of, if any. */
function workFrame(
  context: FrameContext,
  entry: WorkBlock,
  of: { readonly message: string; readonly parent: string | null },
): JsonRecord {
  const { parent } = of;
  const uuid = context.uuid();
  if (entry.kind === "result") {
    return {
      ...toolResultFrame(context.sessionId, [toolResultBlockOf(entry.call, entry)], { uuid }),
      [wireNames.parentToolUseId]: parent,
    };
  }
  let block: JsonRecord;
  let model = "";
  if (entry.kind === "text") {
    block = { type: "text", text: entry.text };
    ({ model } = entry);
  } else {
    block = { type: "tool_use", name: entry.name, input: entry.input, id: entry.call };
  }
  const message = assistantMessageOf({ id: of.message, model, content: [block], stopReason: null });
  return assistantFrame(context.sessionId, message, { uuid, parentToolUseId: parent });
}
function childFrame(
  context: FrameContext,
  event: Extract<Observation, { kind: "childMessage" }>,
): JsonRecord {
  const { contentBlock, parent, child } = event;
  return {
    ...workFrame(context, contentBlock, { message: context.uuid(), parent }),
    [wireNames.agentId]: child,
  };
}
/** The message a step of AGY's is. What is passed on of it as it is written, and the whole of it, are one message. */
function messageIdOf(context: FrameContext, step: number): string {
  return `msg_${context.sessionId}_${step}`;
}
/** AGY's own work in the chat. A call is shown as Claude Code's call of the same kind, which Desktop has a card for. */
function messageFrame(context: FrameContext, event: Extract<Observation, { kind: "message" }>): JsonRecord {
  let { contentBlock } = event;
  if (contentBlock.kind === "tool") {
    const { name, input } = contentBlock;
    const card = toolCardOf({ name, title: name, kind: "other", rawInput: input });
    contentBlock = { ...contentBlock, name: card.name, input: card.input };
  }
  return workFrame(context, contentBlock, { message: messageIdOf(context, event.step), parent: null });
}
/** The next words of an answer, or its end, as the stream of its message. */
function partialFrames(
  context: FrameContext,
  event: Extract<Observation, { kind: "partial" | "partialEnd" }>,
): JsonRecord[] {
  const events: JsonRecord[] = [];
  if (event.kind === "partialEnd") {
    events.push(blockStopEvent(0), ...messageEndEvents("end_turn"));
  } else {
    if (event.isFirst) {
      const id = messageIdOf(context, event.step);
      events.push(messageStartEvent(id, ""), blockStartEvent(0, writtenBlockOf("text", "")));
    }
    events.push(blockDeltaEvent(0, "text", event.text));
  }
  return events.map((one) => streamEventFrame(context, one));
}

export { childFrame, messageFrame, partialFrames, reviewFrame, taskFrame };
