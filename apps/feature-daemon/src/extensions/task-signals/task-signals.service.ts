import type { JsonObject } from "@seatd/protocol/json-value.types";
import { err, ok, type ParseResult } from "@seatd/protocol/protocol-result";
import {
  parseTaskSignal,
  TASK_KEYS,
  TASK_SIGNALS_CAPABILITY,
  type TaskSignalRequest,
} from "@seatd/protocol/task-signals";
import type { Clock } from "#kernel/clock.port.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { IdSource } from "#kernel/id-source.port.ts";
import type { Principal } from "#kernel/principal.ts";
import type { Result } from "#kernel/result.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { FeatureServices, VerbExtensionFactory } from "#server/feature-ports.port.ts";
import type {
  ExtensionCall,
  ExtensionVerb,
  ExtensionWaits,
  VerbExtension,
} from "#server/verb-extension.port.ts";

type Enable = Extract<TaskSignalRequest, { action: "enable" }>;
type Reply = ParseResult<JsonObject>;
type Listener = (reply: Reply) => void;

interface Runs {
  seatOf(name: SeatName): SeatName;
  liveRun(seat: SeatName): EpisodeId | undefined;
  isAlive(seat: SeatName): boolean;
  watch(seat: SeatName, changed: () => void): () => void;
  uuid(): string;
  now(): number;
}

interface State {
  readonly runs: Runs;
  readonly tasks: Map<SeatName, Task>;
}

interface Task {
  readonly id: string;
  readonly episode: string;
  readonly role: Enable["role"];
  readonly events: JsonObject[];
  readonly listeners: Set<Listener>;
  isCompleted: boolean;
  unwatch(): void;
}

// A small replay window for a local reader between calls, never the seat's output ring or durable journal.
const WINDOW_SIZE = 64;
const DISABLED = err({
  code: "BACKEND_DENIED",
  reason: "task signals are not enabled for this run",
} as const);

function target(args: JsonObject | undefined): SeatName | undefined {
  if (typeof args?.seat !== "string") {
    return undefined;
  }
  const seat = parseSeatName(args.seat);
  if (seat.ok) {
    return seat.value;
  }
  return undefined;
}

function publish(task: Task, event: JsonObject): Reply {
  task.events.push(event);
  if (task.events.length > WINDOW_SIZE) {
    task.events.shift();
  }
  // A waiting reader hears one reply, so it leaves the set as it is answered.
  const waiting = [...task.listeners];
  task.listeners.clear();
  for (const notify of waiting) {
    notify(ok({ events: [event] }));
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

function eventOf(runs: Runs, task: Task, detail: JsonObject): JsonObject {
  return {
    source: "seatd",
    [TASK_KEYS.event]: runs.uuid(),
    [TASK_KEYS.timestamp]: runs.now(),
    [TASK_KEYS.episode]: task.episode,
    [TASK_KEYS.task]: task.id,
    role: task.role,
    ...detail,
  };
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

function enable(state: State, seat: SeatName, request: Enable): Reply {
  const { runs, tasks } = state;
  const generation = runs.liveRun(seat);
  if (generation === undefined) {
    return err({ code: "UNKNOWN_SEAT", reason: "task signals require a running seat" });
  }
  if (tasks.has(seat)) {
    return err({ code: "BACKEND_DENIED", reason: "disable this run before enabling another task" });
  }
  const parent = request.parent_task_id;
  if (
    parent !== undefined &&
    ![...tasks.values()].some(
      (candidate) => candidate.id === parent && candidate.episode === request.episode_id,
    )
  ) {
    return err({ code: "BACKEND_DENIED", reason: "parent task not active in this episode" });
  }
  const task: Task = {
    id: runs.uuid(),
    episode: request.episode_id,
    role: request.role,
    events: [],
    listeners: new Set(),
    isCompleted: false,
    unwatch: runs.watch(seat, () => {
      if (tasks.get(seat) !== task) {
        return;
      }
      if (runs.isAlive(seat)) {
        const current = runs.liveRun(seat);
        if (current !== undefined && current !== generation) {
          forget(tasks, seat, task);
        }
        return;
      }
      if (task.listeners.size > 0) {
        publish(task, eventOf(runs, task, { kind: "seat_exited", provenance: "observed" }));
      }
      forget(tasks, seat, task);
    }),
  };
  tasks.set(seat, task);
  const link: Record<string, string> = {};
  if (parent !== undefined) {
    link[TASK_KEYS.parent] = parent;
  }
  return publish(task, eventOf(runs, task, { kind: "seat_live", provenance: "observed", ...link }));
}

function change(
  state: State,
  seat: SeatName,
  request: Exclude<TaskSignalRequest, { action: "events" }>,
): Reply {
  if (request.action === "enable") {
    return enable(state, seat, request);
  }
  const { tasks, runs } = state;
  const task = tasks.get(seat);
  if (request.action === "disable") {
    if (task !== undefined) {
      forget(tasks, seat, task);
      unlink(tasks, task);
    }
    return ok({ enabled: false });
  }
  if (task?.id !== request.task_id) {
    return DISABLED;
  }
  if (request.kind === "completion") {
    // A task completes once; a consumer counting completions must never see a second.
    if (task.isCompleted) {
      return err({ code: "BACKEND_DENIED", reason: "this task already reported its completion" });
    }
    task.isCompleted = true;
  }
  const detail: Record<string, string> = {};
  if (request.kind === "verifier") {
    detail.result = request.result;
  }
  return publish(task, eventOf(runs, task, { kind: request.kind, provenance: "reported", ...detail }));
}

/** A run has no signal state or watcher until the host enables one. Nothing is inherited at spawn or adoption. */
function extensionOf(runs: Runs): VerbExtension {
  const state: State = { runs, tasks: new Map() };

  function parse(args: JsonObject | undefined): Result<ExtensionCall, string> {
    const parsed = parseTaskSignal(args);
    if (!parsed.ok) {
      return err(parsed.error.reason);
    }
    const name = target(args);
    if (name === undefined) {
      return err("invalid task signal seat");
    }
    const request = parsed.value;
    if (request.action === "events") {
      return ok({
        wait: async (_caller: Principal, waits: ExtensionWaits): Promise<Reply> => {
          const seat = runs.seatOf(name);
          const task = state.tasks.get(seat);
          if (task?.id !== request.task_id) {
            return DISABLED;
          }
          return await eventsAfter(task, request.after, waits);
        },
      });
    }
    return ok({
      run: (): Reply => change(state, runs.seatOf(name), request),
    });
  }

  const verb: ExtensionVerb = {
    verbClass: "ordinary",
    isHostOnly: true,
    targetOf: (_caller: Principal, args: JsonObject | undefined) => target(args),
    parse,
  };
  return { capabilities: [TASK_SIGNALS_CAPABILITY], verbs: new Map([["taskSignals", verb]]) };
}

export function taskSignals(clock: Clock, ids: IdSource): VerbExtensionFactory {
  return ({ seats, seatChanges }: FeatureServices): VerbExtension =>
    extensionOf({
      seatOf: seats.seatOf,
      liveRun: seats.liveRun,
      isAlive: seats.isAlive,
      watch: seatChanges.watch,
      uuid: () => ids.uuid(),
      now: () => clock.now(),
    });
}
