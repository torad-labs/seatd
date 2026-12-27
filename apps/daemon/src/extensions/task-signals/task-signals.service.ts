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
import { formatSeatId } from "#kernel/seat-id.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { FeatureServices } from "#server/feature-ports.port.ts";
import type {
  ExtensionCall,
  ExtensionVerb,
  ExtensionWaits,
  VerbExtension,
} from "#server/verb-extension.port.ts";
import { activity, exitStatus, fleetOutcome, observationsAt, prompts } from "./task-observations.service.ts";

import {
  DISABLED,
  eventOf,
  eventsAfter,
  forget,
  publish,
  publishBatch,
  type Task,
  unlink,
} from "./task-window.service.ts";

type Enable = Extract<TaskSignalRequest, { action: "enable" }>;
type Reply = ParseResult<JsonObject>;

const NOT_RUNNING = err({ code: "UNKNOWN_SEAT", reason: "task signals require a running seat" } as const);

type Seats = Pick<FeatureServices["seats"], "seatOf" | "liveRun" | "isAlive" | "exitedFacts">;

interface Runs {
  defer(run: () => void): void;
  seatOf(name: SeatName): SeatName;
  liveRun(seat: SeatName): EpisodeId | undefined;
  isAlive(seat: SeatName): boolean;
  readonly exitedFacts: Seats["exitedFacts"];
  watch(seat: SeatName, changed: () => void): () => void;
  uuid(): string;
  now(): number;
}

interface State {
  readonly runs: Runs;
  readonly tasks: Map<SeatName, Task>;
}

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

function finishRun(
  state: State,
  task: Task,
  { seat, generation }: { seat: SeatName; generation: EpisodeId },
): void {
  const { tasks, runs } = state;
  if (tasks.get(seat) !== task) {
    return;
  }
  if (task.listeners.size > 0) {
    const batch: JsonObject[] = [];
    if (task.isExtended) {
      const status = exitStatus(runs.exitedFacts?.(formatSeatId(generation)));
      if (status !== undefined) {
        batch.push(eventOf(runs, task, status));
      }
    }
    batch.push(eventOf(runs, task, { kind: "seat_exited", provenance: "observed" }));
    publishBatch(task, batch);
  }
  forget(tasks, seat, task);
}

function enable(state: State, seat: SeatName, request: Enable): Reply {
  const { runs, tasks } = state;
  const generation = runs.liveRun(seat);
  if (generation === undefined) {
    return NOT_RUNNING;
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
    ...observationsAt(runs.now(), request.extended === true),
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
      // The registry announces death before the transition stamps its reason (including a host kill).
      // Read that generation's facts after its effects, still before the next I/O turn.
      task.unwatch();
      runs.defer(() => finishRun(state, task, { seat, generation }));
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
  request: Exclude<TaskSignalRequest, { action: "enable" | "events" }>,
): Reply {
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
    // An attempt completes once. Only a successful fleet retry reopens it.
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
function extensionOf(state: State): VerbExtension {
  const { runs } = state;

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
    if (request.action === "enable") {
      return ok({
        wait: async (_caller: Principal, waits: ExtensionWaits): Promise<Reply> => {
          const seat = runs.seatOf(name);
          // A starting seat is already listed and alive, so its caller is answered once its launch is.
          const launch = await waits.seat(seat, (view) => view.state !== "starting");
          if (launch.kind === "ended") {
            return NOT_RUNNING;
          }
          return enable(state, seat, request);
        },
      });
    }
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
    access: { callers: "hostOnly", attach: "never", mode: "admin", targetRelations: ["host"] },
    targetOf: (_caller: Principal, args: JsonObject | undefined) => target(args),
    parse,
  };
  return { capabilities: [TASK_SIGNALS_CAPABILITY], verbs: new Map([["taskSignals", verb]]) };
}

interface SignalServices {
  readonly seats: Seats;
  readonly seatChanges: Pick<FeatureServices["seatChanges"], "watch">;
}

interface TaskSignals {
  extension(services: SignalServices): VerbExtension;
  readonly sink: {
    onActivityReading(seat: SeatName, reading: Parameters<typeof activity>[1]): void;
    onPromptCounts(seat: SeatName, counts: Parameters<typeof prompts>[1]): void;
    onFleetOutcome(seat: SeatName, outcome: Parameters<typeof fleetOutcome>[1]): void;
  };
}

const DEFAULT_STALL_MS = 60_000;

export function createTaskSignals(
  clock: Pick<Clock, "now" | "defer">,
  ids: Pick<IdSource, "uuid">,
  { stallThresholdMs = DEFAULT_STALL_MS }: { readonly stallThresholdMs?: number | undefined } = {},
): TaskSignals {
  const tasks = new Map<SeatName, Task>();
  const source = { now: (): number => clock.now(), uuid: (): string => ids.uuid() };

  function emit(task: Task, detail: JsonObject | undefined): void {
    if (detail !== undefined) {
      publish(task, eventOf(source, task, detail));
    }
  }

  return {
    extension({ seats, seatChanges }: SignalServices): VerbExtension {
      return extensionOf({
        tasks,
        runs: {
          seatOf: seats.seatOf,
          liveRun: seats.liveRun,
          isAlive: seats.isAlive,
          exitedFacts: seats.exitedFacts,
          watch: seatChanges.watch,
          defer: clock.defer,
          ...source,
        },
      });
    },
    sink: {
      onActivityReading(seat: SeatName, reading: Parameters<typeof activity>[1]): void {
        const task = tasks.get(seat);
        if (task?.isExtended === true) {
          emit(task, activity(task, reading, { stallThresholdMs }));
        }
      },
      onPromptCounts(seat: SeatName, counts: Parameters<typeof prompts>[1]): void {
        const task = tasks.get(seat);
        if (task?.isExtended === true) {
          const changes = prompts(task, counts);
          if (changes.length > 0) {
            publishBatch(
              task,
              changes.map((detail) => eventOf(source, task, detail)),
            );
          }
        }
      },
      onFleetOutcome(seat: SeatName, outcome: Parameters<typeof fleetOutcome>[1]): void {
        const task = tasks.get(seat);
        if (task !== undefined) {
          emit(task, fleetOutcome(task, outcome));
        }
      },
    },
  };
}
