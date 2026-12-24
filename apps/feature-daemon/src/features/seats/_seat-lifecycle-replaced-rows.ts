import {
  awaiting,
  HUNG_UP_EXIT,
  killing,
  LEADER_PID,
  live,
  liveBare,
  liveScoped,
  type Row,
  SCOPE,
} from "./_seat-lifecycle-states.ts";
import type { SeatEffect, SeatLifecycleEvent } from "./seat.types.ts";

/** The pid of the program a pipe seat's caller started in place of the one before. */
const NEXT_PID: number = LEADER_PID + 1;
const REPLACED: SeatLifecycleEvent = { kind: "leaderReplaced", pid: NEXT_PID };
const MOVED: SeatEffect = { kind: "replaceProcessPid", pid: NEXT_PID };

/**
 * A pipe seat's program replaced under the seat. A live seat runs on with the next one. A killed seat ends the next one
 * too, and ends only once it has: its caller was between two programs as the kill landed, and started the next whatever
 * the kill did.
 */
export const replacedRows: readonly Row[] = [
  {
    name: "live, leaderReplaced, has scope: live with the next program's pid, the start it began at kept",
    from: liveScoped,
    event: REPLACED,
    to: live(SCOPE, NEXT_PID),
    effects: [MOVED],
  },
  {
    name: "live, leaderReplaced, no scope: live with the next program's pid, the start it began at kept",
    from: liveBare,
    event: REPLACED,
    to: live(undefined, NEXT_PID),
    effects: [MOVED],
  },
  {
    name: "killing, leaderReplaced after the scope stop answered: the next program is in that scope, so the stop starts over",
    from: killing({ scope: SCOPE, attempts: 3, isConfirmed: true }),
    event: REPLACED,
    to: killing({ scope: SCOPE, attempts: 1, isConfirmed: false, pid: NEXT_PID }),
    effects: [MOVED, { kind: "stopScope", scope: SCOPE, attempt: 1 }],
  },
  {
    name: "killing, leaderReplaced after a stop that landed: the stop starts over, and the killed stamp stands",
    from: killing({ scope: SCOPE, attempts: 1, isConfirmed: true, isStamped: true }),
    event: REPLACED,
    to: killing({ scope: SCOPE, attempts: 1, isConfirmed: false, isStamped: true, pid: NEXT_PID }),
    effects: [MOVED, { kind: "stopScope", scope: SCOPE, attempt: 1 }],
  },
  {
    name: "killing, leaderReplaced before the scope stop answers: that stop, or its retry, answers for the next program",
    from: killing({ scope: SCOPE, attempts: 2, isConfirmed: false }),
    event: REPLACED,
    to: killing({ scope: SCOPE, attempts: 2, isConfirmed: false, pid: NEXT_PID }),
    effects: [MOVED],
  },
  {
    name: "killing, leaderReplaced, no scope: SIGKILL the next program as well",
    from: killing({ scope: undefined, attempts: 0, isConfirmed: false }),
    event: REPLACED,
    to: killing({ scope: undefined, attempts: 0, isConfirmed: false, pid: NEXT_PID }),
    effects: [MOVED, { kind: "killProcess" }],
  },
  {
    name: "exitedAwaitingScope, leaderReplaced: the end stands, the next program is killed and its scope stopped once more",
    from: awaiting({ exit: HUNG_UP_EXIT, deferredStamp: undefined, attempts: 2 }),
    event: REPLACED,
    to: awaiting({ exit: HUNG_UP_EXIT, deferredStamp: undefined, attempts: 2 }),
    effects: [{ kind: "killProcess" }, { kind: "stopScope", scope: SCOPE, attempt: 2 }],
  },
];
