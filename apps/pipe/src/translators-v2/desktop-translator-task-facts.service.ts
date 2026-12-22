import type { CoreFact } from "@seatd/protocol/pipe-interfaces.types";
import type { DesktopHost } from "./desktop-translator.types.ts";
import {
  backgroundTasksChangedFrame,
  type DesktopTaskRecord,
  taskLostFrame,
  taskNotificationFrame,
  taskStartedFrame,
  taskTypeFor,
} from "./desktop-translator-tasks.policy.ts";

/* The program's background work, as Desktop's task panel is told of it. */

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
    const record: DesktopTaskRecord = {
      taskId: fact.payload.task,
      toolUseId: fact.id,
      taskType: taskTypeFor(fact.payload.kind),
      description: `${fact.payload.kind} (${fact.payload.owner})`,
      owner: fact.payload.owner,
      parent: fact.payload.parent,
      stop: fact.payload.stop,
    };
    host.tasks.set(record.taskId, record);
    return [
      taskStartedFrame(host.sessionId, record, { uuid: host.nextUuid() }),
      backgroundTasksChangedFrame(host.sessionId, [...host.tasks.values()], { uuid: host.nextUuid() }),
    ];
  }
  const existing = host.tasks.get(fact.payload.task);
  if (existing === undefined) {
    return [];
  }
  host.tasks.delete(fact.payload.task);
  return [
    endFrame(host, existing, fact.payload.status),
    backgroundTasksChangedFrame(host.sessionId, [...host.tasks.values()], { uuid: host.nextUuid() }),
  ];
}

export { handleTaskFact };
