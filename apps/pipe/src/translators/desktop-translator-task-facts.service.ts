import type { AdapterFact, CoreFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { ToolCard } from "../acp/acp.types.ts";
import { GONE_SUMMARY } from "../acp/acp-carried-launches.policy.ts";
import {
  backgroundTasksChangedFrame as listed,
  taskNotificationFrame,
  taskProgressFrame,
  taskStartedFrame,
} from "../acp/acp-control-frames.policy.ts";
import { isJsonRecord, stringField } from "../acp/acp-json.policy.ts";
import { subagentStepFramesOf } from "../acp/acp-subagent-transcript.policy.ts";
import type { ActiveTaskSummary, TrackedTaskKind } from "../acp/acp-task.types.ts";
import { callToldOf, forgetTaskRow } from "./desktop-task-row-call.policy.ts";
import type { DesktopHost } from "./desktop-translator.types.ts";
import {
  backgroundTasksChangedFrame,
  type DesktopTaskRecord,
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

/** An end Desktop has a status for. */
function isToldEnd(outcome: unknown): outcome is "completed" | "failed" | "stopped" {
  return outcome === "completed" || outcome === "failed" || outcome === "stopped";
}

/** A row's end as Desktop is told one: a status it has for it, and the end's summary. */
interface ToldEnd {
  readonly status: "completed" | "failed" | "stopped";
  readonly summary: string;
}

/** The end a row's fact tells, when it is one Desktop has a status for: one, or none. */
function toldEndOf({ summary, outcome }: Fields): ToldEnd[] {
  if (typeof summary === "string" && isToldEnd(outcome)) {
    return [{ status: outcome, summary }];
  }
  return [];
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
 * The session lists foreground calls, carried work and background tasks. Only the latter's facts grant Stop. Which
 * tool use Desktop is told a row under is `desktop-task-row-call.policy.ts`'s to say, and a row's end, whatever its
 * outcome, is where the row leaves that policy's memory.
 */
function taskDisplayOf(host: DesktopHost, { name, payload }: AdapterFact): string[] {
  const context = { sessionId: host.sessionId, uuid: (): string => host.nextUuid() };
  if (name === "taskList" && Array.isArray(payload.rows)) {
    return [framedWire(listed(context, payload.rows.flatMap(rowOf)))];
  }
  if (name === "taskProgress" && Array.isArray(payload.tools)) {
    return childTools(host, payload);
  }
  const { row: taskId, call, work: taskType, isBackgrounded, title: description, summary } = payload;
  if (!(isName(taskId) && isName(call) && isTaskKind(taskType) && typeof isBackgrounded === "boolean")) {
    return [];
  }
  const toolUseId = callToldOf(host.taskCalls, { row: taskId, call, ofCall: payload.ofCall });
  const display = { taskId, toolUseId, taskType, isBackgrounded };
  if (name === "taskRow" && payload.status === "ended") {
    forgetTaskRow(host.taskCalls, taskId);
    return toldEndOf(payload).map((end) =>
      framedWire(taskNotificationFrame(context, { ...display, ...end })),
    );
  }
  if (typeof description !== "string" || !isJsonRecord(payload)) {
    return [];
  }
  if (name === "taskRow" && payload.status === "started") {
    const subagentType = stringField(payload, "subagent");
    return [framedWire(taskStartedFrame(context, { ...display, description, subagentType }))];
  }
  if (name === "taskProgress" && typeof summary === "string") {
    return [framedWire(taskProgressFrame(context, { ...display, description, summary }))];
  }
  return [];
}

/**
 * A task that is gone with nobody left to say how it ended gets no status: that would claim an end, and Desktop has none
 * for it. The task is told to run no more, and is left out of the list of those that do.
 */
function endFrame(
  host: DesktopHost,
  task: DesktopTaskRecord,
  end: Extract<CoreFact, { readonly name: "taskEnded" }>["payload"]["status"],
): string {
  const context = { sessionId: host.sessionId, uuid: (): string => host.nextUuid() };
  const display = { ...task, isBackgrounded: true };
  let status: ToldEnd["status"];
  switch (end) {
    case "succeeded":
      status = "completed";
      break;
    case "failed":
    case "stopped":
      status = end;
      break;
    default:
      return framedWire(taskProgressFrame(context, { ...display, summary: GONE_SUMMARY }));
  }
  return framedWire(
    taskNotificationFrame(context, { ...display, status, summary: `${task.description}: ${status}` }),
  );
}

function handleTaskFact(
  host: DesktopHost,
  fact: Extract<CoreFact, { readonly name: "taskStarted" | "taskEnded" }>,
): string[] {
  const context = { sessionId: host.sessionId, uuid: (): string => host.nextUuid() };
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
      framedWire(taskStartedFrame(context, { ...record, subagentType: undefined, isBackgrounded: true })),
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

export { handleTaskFact, taskDisplayOf };
