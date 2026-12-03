import { nextOwnedCronAt, type OwnedCron } from "./acp-owned-cron.policy.ts";

import type { OwnedScheduleClock } from "./acp-session-deps.types.ts";

type OwnedScheduleTiming =
  | { readonly kind: "timer"; readonly delayMs: number }
  | { readonly kind: "cron"; readonly cron: OwnedCron; readonly maxIterations?: number | undefined };

interface OwnedSchedule {
  readonly id: string;
  readonly prompt: string;
  readonly description?: string | undefined;
  readonly timing: OwnedScheduleTiming;
}

interface OwnedScheduleEvents {
  onFire(task: OwnedSchedule, iteration: number): void;
  onExpire(task: OwnedSchedule): void;
}

interface OwnedSchedules {
  arm(task: OwnedSchedule): boolean;
  stop(id: string): boolean;
  active(): readonly OwnedSchedule[];
  close(): void;
}

interface ArmedSchedule {
  readonly task: OwnedSchedule;
  iteration: number;
  cancelWait(): void;
}

interface SchedulerState {
  readonly clock: OwnedScheduleClock;
  readonly events: OwnedScheduleEvents;
}
const MAX_TIMEOUT_MS = 2_147_483_647;

function firstFireAt(clock: OwnedScheduleClock, timing: OwnedScheduleTiming): number | undefined {
  const now = clock.now();
  if (timing.kind === "cron") {
    return nextOwnedCronAt(timing.cron, now);
  }
  const at = now + timing.delayMs;
  if (Number.isSafeInteger(at) && at > now) {
    return at;
  }
  return undefined;
}

function nextFireAt(state: SchedulerState, entry: ArmedSchedule): number | undefined {
  const { timing } = entry.task;
  if (
    timing.kind === "timer" ||
    (timing.maxIterations !== undefined && entry.iteration >= timing.maxIterations)
  ) {
    return undefined;
  }
  return nextOwnedCronAt(timing.cron, state.clock.now());
}

function armEntry(
  state: SchedulerState,
  tasks: Map<string, ArmedSchedule>,
  entry: ArmedSchedule,
  at: number,
): void {
  entry.cancelWait = state.clock.armAt(at, () => {
    const { task } = entry;
    if (tasks.get(task.id) !== entry) {
      return;
    }
    entry.iteration += 1;
    const next = nextFireAt(state, entry);
    if (next === undefined) {
      tasks.delete(task.id);
    } else {
      armEntry(state, tasks, entry, next);
    }
    state.events.onFire(task, entry.iteration);
    if (next === undefined) {
      state.events.onExpire(task);
    }
  });
}

/** Scheduling and stopping operate on the same session-owned map, without consulting agy or its process table. */
function createOwnedSchedules(clock: OwnedScheduleClock, events: OwnedScheduleEvents): OwnedSchedules {
  const tasks = new Map<string, ArmedSchedule>();
  const state = { clock, events };
  let closed = false;
  return {
    arm(task: OwnedSchedule): boolean {
      const at = firstFireAt(clock, task.timing);
      if (at === undefined || tasks.has(task.id) || closed) {
        return false;
      }
      const entry: ArmedSchedule = { task, iteration: 0, cancelWait: (): void => undefined };
      tasks.set(task.id, entry);
      armEntry(state, tasks, entry, at);
      return true;
    },
    stop(id: string): boolean {
      const entry = tasks.get(id);
      if (entry === undefined) {
        return false;
      }
      tasks.delete(id);
      entry.cancelWait();
      return true;
    },
    active: (): readonly OwnedSchedule[] => [...tasks.values()].map(({ task }) => task),
    close(): void {
      closed = true;
      for (const entry of tasks.values()) {
        entry.cancelWait();
      }
      tasks.clear();
    },
  };
}

function armWallClock(at: number, wake: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  function start(): void {
    timer = setTimeout(onWake, Math.min(MAX_TIMEOUT_MS, Math.max(0, at - Date.now())));
    timer.unref();
  }
  function onWake(): void {
    if (Date.now() >= at) {
      wake();
    } else {
      start();
    }
  }
  start();
  return (): void => clearTimeout(timer);
}

const ownedScheduleClock: OwnedScheduleClock = { now: () => Date.now(), armAt: armWallClock };

export type { OwnedSchedule, OwnedSchedules, OwnedScheduleTiming };
export { createOwnedSchedules, ownedScheduleClock };
