import type { JsonObject } from "@seatd/protocol/json-value.types";
import { err, ok, type ParseResult } from "@seatd/protocol/protocol-result";
import { readTaskSignalReply, TASK_KEYS, type TaskSignalRequest } from "@seatd/protocol/task-signals";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ExtensionWaits } from "#server/verb-extension.port.ts";
import type { observationsAt } from "./task-observations.service.ts";

type Reply = ParseResult<JsonObject>;
type Listener = (reply: Reply) => void;

interface Task extends ReturnType<typeof observationsAt> {
  readonly id: string;
  readonly episode: string;
  readonly role: Extract<TaskSignalRequest, { action: "enable" }>["role"];
  readonly events: JsonObject[];
  readonly listeners: Set<Listener>;
  unwatch(): void;
}

// A small replay window for a local reader between calls, never the seat's output ring or durable journal.
const WINDOW_SIZE = 64;
const DISABLED = err({
  code: "BACKEND_DENIED",
  reason: "task signals are not enabled for this run",
} as const);

/** An event of the task, with a fresh id and dated now. */
function eventOf(source: { uuid(): string; now(): number }, task: Task, detail: JsonObject): JsonObject {
  return {
    source: "seatd",
    [TASK_KEYS.event]: source.uuid(),
    [TASK_KEYS.timestamp]: source.now(),
    [TASK_KEYS.episode]: task.episode,
    [TASK_KEYS.task]: task.id,
    role: task.role,
    ...detail,
  };
}

function publishBatch(task: Task, events: JsonObject[]): Reply {
  const reply = readTaskSignalReply({ events });
  if (!reply.ok || events.length === 0) {
    return reply;
  }
  task.events.push(...events);
  if (task.events.length > WINDOW_SIZE) {
    task.events.splice(0, task.events.length - WINDOW_SIZE);
  }
  // A waiting reader hears one reply, so it leaves the set as it is answered.
  const waiting = [...task.listeners];
  task.listeners.clear();
  for (const notify of waiting) {
    notify(reply);
  }
  return reply;
}

function publish(task: Task, event: JsonObject): Reply {
  const batch = publishBatch(task, [event]);
  if (!batch.ok) {
    return batch;
  }
  return ok(event);
}

/** An up-to-date reader waits on the daemon's normal deadline, disconnect and quiesce machinery. */
async function eventsAfter(task: Task, after: string | undefined, waits: ExtensionWaits): Promise<Reply> {
  if (after === undefined) {
    return ok({ events: task.events.slice() });
  }
  const index = task.events.findIndex((event) => event.event_id === after);
  if (index < 0) {
    return err({ code: "BACKEND_DENIED", reason: "unknown or expired task signal cursor" });
  }
  if (index + 1 < task.events.length) {
    return ok({ events: task.events.slice(index + 1) });
  }
  const next = Promise.withResolvers<Reply>();
  task.listeners.add(next.resolve);
  try {
    return await Promise.race([next.promise, waits.ended().then(() => ok({ events: [] }))]);
  } finally {
    task.listeners.delete(next.resolve);
  }
}

function forget(tasks: Map<SeatName, Task>, seat: SeatName, task: Task): void {
  tasks.delete(seat);
  task.unwatch();
  task.events.length = 0;
  const waiting = [...task.listeners];
  task.listeners.clear();
  for (const notify of waiting) {
    notify(DISABLED);
  }
}

/**
 * A parent that ends normally stays an observed fact in its children's windows. Only the host's explicit
 * revocation withdraws the link, and then from the child's opening event alone: the event and its id stay,
 * so a child's reader keeps its cursor and still sees its run open.
 */
function unlink(tasks: Map<SeatName, Task>, parent: Task): void {
  for (const child of tasks.values()) {
    const index = child.events.findIndex((event) => event[TASK_KEYS.parent] === parent.id);
    const opening = child.events[index];
    if (opening !== undefined) {
      const { [TASK_KEYS.parent]: _revoked, ...rest } = opening;
      child.events[index] = rest;
    }
  }
}

export type { Task };
export { DISABLED, eventOf, eventsAfter, forget, publish, publishBatch, unlink };
