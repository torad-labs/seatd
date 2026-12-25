import {
  awaiting,
  exited,
  GONE,
  HUNG_UP_EXIT,
  KILLED_STAMP,
  killing,
  LEADER_PID,
  live,
  liveBare,
  liveScoped,
  type Row,
  SCOPE,
  SEAT,
  STOPPED,
} from "./_seat-lifecycle-states.ts";
import type { SeatEffect, SeatLifecycleEvent } from "./seat.types.ts";

/** The pid of the program a pipe seat's caller started in place of the one before. */
const NEXT_PID: number = LEADER_PID + 1;
const REPLACED: SeatLifecycleEvent = { kind: "leaderReplaced", pid: NEXT_PID };
const MOVED: SeatEffect = { kind: "replaceProcessPid", pid: NEXT_PID };
/** The stop of the scope, asked again from its first attempt. */
const STARTED_OVER: SeatEffect = { kind: "stopScope", scope: SCOPE, attempt: 1 };
const FAILED: SeatLifecycleEvent = { kind: "scopeStopFailed", reason: "timeout" };
/** What the exit of a hung up program says of it, until a stop proves the kill landed. */
const HUNG_UP_STAMP = { reason: "signaled", cause: undefined } as const;

/**
 * A pipe seat's program replaced under the seat. A live seat runs on with the next one. A killed seat ends the next one
 * too, and ends only once it has: its caller was between two programs as the kill landed, and started the next whatever
 * the kill did. A stop answers only for the program the seat had as it was asked, so it starts over for the next one, and
 * a kill it proved stays proved whatever the stop then finds.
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
    effects: [MOVED, STARTED_OVER],
  },
  {
    name: "killing, leaderReplaced after a stop that landed: the stop starts over, and the killed stamp stands",
    from: killing({ scope: SCOPE, attempts: 1, isConfirmed: true, isStamped: true }),
    event: REPLACED,
    to: killing({ scope: SCOPE, attempts: 1, isConfirmed: false, isStamped: true, pid: NEXT_PID }),
    effects: [MOVED, STARTED_OVER],
  },
  {
    name: "killing, leaderReplaced before the scope stop answers: its answer will say nothing of the next program",
    from: killing({ scope: SCOPE, attempts: 2, isConfirmed: false }),
    event: REPLACED,
    to: killing({ scope: SCOPE, attempts: 2, isConfirmed: false, isOutdated: true, pid: NEXT_PID }),
    effects: [MOVED],
  },
  {
    name: "killing, scopeStopped after its program was replaced: the kill landed, so stamp killed now, and the stop starts over",
    from: killing({ scope: SCOPE, attempts: 2, isConfirmed: false, isOutdated: true }),
    event: STOPPED,
    to: killing({ scope: SCOPE, attempts: 1, isConfirmed: false, isStamped: true }),
    effects: [KILLED_STAMP, STARTED_OVER],
  },
  {
    name: "killing, scopeStopped as gone after its program was replaced: nothing landed yet, and the stop starts over",
    from: killing({ scope: SCOPE, attempts: 2, isConfirmed: false, isOutdated: true }),
    event: GONE,
    to: killing({ scope: SCOPE, attempts: 1, isConfirmed: false }),
    effects: [STARTED_OVER],
  },
  {
    name: "killing, scopeStopFailed at the limit after its program was replaced: the next program has every attempt of its own",
    from: killing({ scope: SCOPE, attempts: 5, isConfirmed: false, isOutdated: true }),
    event: FAILED,
    to: killing({ scope: SCOPE, attempts: 1, isConfirmed: false }),
    effects: [
      { kind: "killProcess" },
      { kind: "scheduleScopeStop", scope: SCOPE, attempt: 1, delayMs: 2000 },
    ],
  },
  {
    name: "killing, processExited after its program was replaced, before the scope stop answers: that stop still starts over",
    from: killing({ scope: SCOPE, attempts: 2, isConfirmed: false, isOutdated: true }),
    event: exited(HUNG_UP_EXIT),
    to: awaiting({
      exit: HUNG_UP_EXIT,
      deferredStamp: HUNG_UP_STAMP,
      attempts: 2,
      isKillUnconfirmed: true,
      isOutdated: true,
    }),
    effects: [],
  },
  {
    name: "killing, leaderReplaced before the stop answers, no scope: its answer will say nothing of the next program",
    from: killing({ scope: undefined, attempts: 1, isConfirmed: false }),
    event: REPLACED,
    to: killing({ scope: undefined, attempts: 1, isConfirmed: false, isOutdated: true, pid: NEXT_PID }),
    effects: [MOVED],
  },
  {
    name: "exitedAwaitingScope, leaderReplaced: the end stands, and the stop yet to answer will say nothing of the next program",
    from: awaiting({ exit: HUNG_UP_EXIT, deferredStamp: undefined, attempts: 2 }),
    event: REPLACED,
    to: awaiting({
      exit: HUNG_UP_EXIT,
      deferredStamp: undefined,
      attempts: 2,
      isOutdated: true,
      pid: NEXT_PID,
    }),
    effects: [],
  },
  {
    name: "exitedAwaitingScope after a kill, scopeStopped after its program was replaced: the kill landed, so stamp killed now, and the stop starts over",
    from: awaiting({
      exit: HUNG_UP_EXIT,
      deferredStamp: HUNG_UP_STAMP,
      attempts: 2,
      isKillUnconfirmed: true,
      isOutdated: true,
      pid: NEXT_PID,
    }),
    event: STOPPED,
    to: awaiting({ exit: HUNG_UP_EXIT, deferredStamp: undefined, attempts: 1, pid: NEXT_PID }),
    effects: [KILLED_STAMP, STARTED_OVER],
  },
  {
    name: "exitedAwaitingScope after a kill, scopeStopped as gone after its program was replaced: the candidate waits on, and the stop starts over",
    from: awaiting({
      exit: HUNG_UP_EXIT,
      deferredStamp: HUNG_UP_STAMP,
      attempts: 2,
      isKillUnconfirmed: true,
      isOutdated: true,
    }),
    event: GONE,
    to: awaiting({
      exit: HUNG_UP_EXIT,
      deferredStamp: HUNG_UP_STAMP,
      attempts: 1,
      isKillUnconfirmed: true,
    }),
    effects: [STARTED_OVER],
  },
  {
    name: "exitedAwaitingScope, scopeStopFailed at the limit after its program was replaced: the next program has every attempt of its own",
    from: awaiting({
      exit: HUNG_UP_EXIT,
      deferredStamp: undefined,
      attempts: 5,
      isOutdated: true,
      pid: NEXT_PID,
    }),
    event: FAILED,
    to: awaiting({ exit: HUNG_UP_EXIT, deferredStamp: undefined, attempts: 1, pid: NEXT_PID }),
    effects: [{ kind: "scheduleScopeStop", scope: SCOPE, attempt: 1, delayMs: 2000 }],
  },
  {
    name: "exitedAwaitingScope, scopeStopFailed at the limit for the next program: stuck with that one",
    from: awaiting({ exit: HUNG_UP_EXIT, deferredStamp: undefined, attempts: 5, pid: NEXT_PID }),
    event: FAILED,
    to: { kind: "stuck", seat: SEAT, pid: NEXT_PID, scope: SCOPE, exit: HUNG_UP_EXIT },
    effects: [
      { kind: "stampEpisode", reason: "faultTruncated", cause: undefined },
      { kind: "publishExit", exit: HUNG_UP_EXIT },
      { kind: "closeScreen" },
    ],
  },
];
