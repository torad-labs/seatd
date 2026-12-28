import type { AdapterFact, CoreFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { ToolCard } from "../acp/acp.types.ts";
import {
  taskNotificationFrame as ended,
  backgroundTasksChangedFrame as listed,
  taskStartedFrame as started,
  taskProgressFrame,
} from "../acp/acp-control-frames.policy.ts";
import { isJsonRecord, stringField } from "../acp/acp-json.policy.ts";
import { subagentStepFramesOf } from "../acp/acp-subagent-transcript.policy.ts";
import type { ActiveTaskSummary, TrackedTaskKind } from "../acp/acp-task.types.ts";
import type { DesktopHost } from "./desktop-translator.types.ts";
import {
  backgroundTasksChangedFrame,
  type DesktopTaskRecord,
  taskLostFrame,
  taskNotificationFrame,
  taskStartedFrame,
  taskTypeFor,
} from "./desktop-translator-tasks.policy.ts";
import { framedWire } from "./translator-wire.policy.ts";

/* The program's background work, as Desktop's task panel is told of it. */

function taskOf(host: DesktopHost, target: unknown): DesktopTaskRecord | undefined {
  return [...host.tasks.values()].find((row) => (row.target ?? row.taskId) === target);
}

function isTaskKind(value: unknown): value is TrackedTaskKind {
  return value === "local_agent" || value === "local_bash" || value === "local_workflow";
}

function rowOf(row: unknown): ActiveTaskSummary[] {
  if (!(isJsonRecord(row) && isName(row.task) && isTaskKind(row.work) && typeof row.title === "string")) {
    return [];
  }
  return [{ taskId: row.task, taskType: row.work, description: row.title }];
}

/** Subagent tool cards are display-only, under the live parent's id. They never join the parent turn's calls. */
function childTools(host: DesktopHost, { task, tools }: Fields): string[] {
  const row = taskOf(host, task);
  if (row?.taskType !== "local_agent" || !Array.isArray(tools)) {
    return [];
  }
  const toolCards: ToolCard[] = [];
  for (const tool of tools) {
    if (isJsonRecord(tool) && isName(tool.name) && isJsonRecord(tool.input)) {
      toolCards.push({ name: tool.name, title: tool.name, input: tool.input, trackedTask: undefined });
    }
  }
  // Its summary already arrived in the preceding progress fact.
  const [, ...calls] = subagentStepFramesOf(
    { sessionId: host.sessionId, uuid: () => host.nextUuid() },
    {
      ...row,
      isBackgrounded: true,
      model: host.model,
      step: { toolCards, summary: "" },
    },
  );
  return calls.map(framedWire);
}

/**
 * The tool call Desktop is told a task's row is under: the one place that decides it. A command left running is
 * still the Bash call Desktop drew, so its row is told under that call and Desktop keeps the one row it has: it
 * draws a row of its own only for a task whose call it never drew. The program goes on knowing the task by its own
 * name, which Desktop is never told. Only the row's start names the call it was left of, and a row shown again after
 * the program was replaced names the task alone, so the call is kept with the row until the row ends.
 */
function callToldOf(
  host: DesktopHost,
  { row, call, ofCall }: { readonly row: string; readonly call: string; readonly ofCall: unknown },
): string {
  if (isName(ofCall)) {
    host.taskCalls.set(row, { told: ofCall, own: call });
  }
  return host.taskCalls.get(row)?.told ?? call;
}

/**
 * The program's own name for what Desktop names by a tool use: the task whose open row Desktop was told under that
 * call, else the tool use itself. Desktop knows such a task by its call alone, and the program by the task's name.
 */
function ownNameOf(host: DesktopHost, toolUse: string): string {
  for (const { told, own } of host.taskCalls.values()) {
    if (told === toolUse) {
      return own;
    }
  }
  return toolUse;
}

/** The session lists foreground calls, carried work and background tasks. Only the latter's facts grant Stop. */
function taskDisplayOf(host: DesktopHost, { name, payload }: AdapterFact): string[] {
  const context = { sessionId: host.sessionId, uuid: (): string => host.nextUuid() };
  if (name === "taskList" && Array.isArray(payload.rows)) {
    return [framedWire(listed(context, payload.rows.flatMap(rowOf)))];
  }
  if (name === "taskProgress" && Array.isArray(payload.tools)) {
    return childTools(host, payload);
  }
  const { row: taskId, call, work: taskType, isBackgrounded, title: description, summary, outcome } = payload;
  if (!(isName(taskId) && isName(call) && isTaskKind(taskType) && typeof isBackgrounded === "boolean")) {
    return [];
  }
  const toolUseId = callToldOf(host, { row: taskId, call, ofCall: payload.ofCall });
  const display = { taskId, toolUseId, taskType, isBackgrounded };
  if (
    name === "taskRow" &&
    payload.status === "ended" &&
    typeof summary === "string" &&
    (outcome === "completed" || outcome === "failed" || outcome === "stopped")
  ) {
    host.taskCalls.delete(taskId);
    return [framedWire(ended(context, { ...display, status: outcome, summary }))];
  }
  if (typeof description !== "string" || !isJsonRecord(payload)) {
    return [];
  }
  if (name === "taskRow" && payload.status === "started") {
    const subagentType = stringField(payload, "subagent");
    return [framedWire(started(context, { ...display, description, subagentType }))];
  }
  if (name === "taskProgress" && typeof summary === "string") {
    return [framedWire(taskProgressFrame(context, { ...display, description, summary }))];
  }
  return [];
}

function endFrame(
  host: DesktopHost,
  task: DesktopTaskRecord,
  end: Extract<CoreFact, { readonly name: "taskEnded" }>["payload"]["status"],
): string {
  const uuid = host.nextUuid();
  switch (end) {
    case "succeeded":
      return taskNotificationFrame(host.sessionId, task, { status: "completed", uuid });
    case "failed":
    case "stopped":
      return taskNotificationFrame(host.sessionId, task, { status: end, uuid });
    default:
      return taskLostFrame(host.sessionId, task, { uuid });
  }
}

function handleTaskFact(
  host: DesktopHost,
  fact: Extract<CoreFact, { readonly name: "taskStarted" | "taskEnded" }>,
): string[] {
  if (fact.name === "taskStarted") {
    const { call, row, task, title, kind } = fact.payload;
    const record: DesktopTaskRecord = {
      taskId: task,
      ...(host.context?.catalog.facts.taskRow !== undefined && isName(row) && { taskId: row, target: task }),
      toolUseId: fact.id,
      ...(isName(call) && { toolUseId: call }),
      taskType: taskTypeFor(kind),
      description: title ?? `${kind} (${fact.payload.owner})`,
      owner: fact.payload.owner,
      parent: fact.payload.parent,
      stop: fact.payload.stop,
    };
    host.tasks.set(record.taskId, record);
    if (record.target !== undefined) {
      return [];
    }
    return [
      taskStartedFrame(host.sessionId, record, { uuid: host.nextUuid() }),
      backgroundTasksChangedFrame(host.sessionId, [...host.tasks.values()], { uuid: host.nextUuid() }),
    ];
  }
  const existing = taskOf(host, fact.payload.task);
  if (existing === undefined) {
    return [];
  }
  host.tasks.delete(existing.taskId);
  if (existing.target !== undefined) {
    return [];
  }
  return [
    endFrame(host, existing, fact.payload.status),
    backgroundTasksChangedFrame(host.sessionId, [...host.tasks.values()], { uuid: host.nextUuid() }),
  ];
}

export { handleTaskFact, ownNameOf, taskDisplayOf };
