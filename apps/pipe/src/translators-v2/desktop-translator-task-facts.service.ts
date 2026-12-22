import type { CoreFact } from "@seatd/protocol/pipe-interfaces.types";
import type { DesktopFactHost } from "./desktop-translator.types.ts";
import {
  backgroundTasksChangedFrame,
  type DesktopTaskRecord,
  taskNotificationFrame,
  taskStartedFrame,
  taskTypeFor,
} from "./desktop-translator-tasks.policy.ts";

/* The program's background work, as Desktop's task panel is told of it. */

function handleTaskFact(
  host: DesktopFactHost,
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
  let status: "completed" | "failed" | "stopped" = "stopped";
  if (fact.payload.status === "succeeded") {
    status = "completed";
  } else if (fact.payload.status === "failed") {
    status = "failed";
  }
  return [
    taskNotificationFrame(host.sessionId, existing, { status, uuid: host.nextUuid() }),
    backgroundTasksChangedFrame(host.sessionId, [...host.tasks.values()], { uuid: host.nextUuid() }),
  ];
}

export { handleTaskFact };
