import {
  awaiting,
  CLEAN_EXIT,
  exited,
  HUNG_UP_EXIT,
  KILLED_STAMP,
  killing,
  LEADER_PID,
  liveBare,
  type Row,
  SEAT,
  SIG9_EXIT,
  SIGKILLED_EXIT,
  STOPPED,
  VANISHED_CAUSE,
} from "./_seat-lifecycle-states.ts";
import { UNOBSERVED_EXIT } from "./seat.types.ts";

/**
 * What a kill of a seat with no scope does and may stamp: its leader is all there is to stop, and the stop of it answers,
 * fails and is tried again as the stop of a scope does. An exit before that answer waits for it: the stop of a program no
 * terminal holds hangs up on it first, and may still be ending what it started.
 */
export const bareKillRows: readonly Row[] = [
  {
    name: "killing, processExited by a signal other than SIGKILL, its stop answered gone, no scope: the exit is the evidence, so stamp signaled, not killed",
    from: killing({ scope: undefined, attempts: 1, isConfirmed: true }),
    event: exited(HUNG_UP_EXIT),
    to: { kind: "settled", seat: SEAT, exit: HUNG_UP_EXIT },
    effects: [
      { kind: "stampEpisode", reason: "signaled", cause: undefined },
      { kind: "publishExit", exit: HUNG_UP_EXIT },
      { kind: "closeScreen" },
    ],
  },
  {
    name: "killing, processExited naturally, its stop answered gone, no scope: stamp natural, never killed",
    from: killing({ scope: undefined, attempts: 1, isConfirmed: true }),
    event: exited(CLEAN_EXIT),
    to: { kind: "settled", seat: SEAT, exit: CLEAN_EXIT },
    effects: [
      { kind: "stampEpisode", reason: "natural", cause: undefined },
      { kind: "publishExit", exit: CLEAN_EXIT },
      { kind: "closeScreen" },
    ],
  },
  {
    name: "killing, processExited by SIG9, its stop answered gone, no scope: the number's spelling of SIGKILL proves the kill landed too",
    from: killing({ scope: undefined, attempts: 1, isConfirmed: true }),
    event: exited(SIG9_EXIT),
    to: { kind: "settled", seat: SEAT, exit: SIG9_EXIT },
    effects: [KILLED_STAMP, { kind: "publishExit", exit: SIG9_EXIT }, { kind: "closeScreen" }],
  },
  {
    name: "killing, processExited by exit code 137, its stop answered gone, no scope: a wrapper's report is no proof our kill landed, so stamp it as the classifier does",
    from: killing({ scope: undefined, attempts: 1, isConfirmed: true }),
    event: exited({ code: 137, signal: undefined }),
    to: { kind: "settled", seat: SEAT, exit: { code: 137, signal: undefined } },
    effects: [
      {
        kind: "stampEpisode",
        reason: "faultTruncated",
        cause:
          "sigkill: oom-kill suspected under seat memory caps; journal evidence unavailable — failing toward fault_truncated; exitCode=137 signal=none",
      },
      { kind: "publishExit", exit: { code: 137, signal: undefined } },
      { kind: "closeScreen" },
    ],
  },
  {
    name: "killing, processExited after a delivered Stop already stamped it, no scope: no second stamp",
    from: killing({ scope: undefined, attempts: 1, isConfirmed: true, isStamped: true }),
    event: exited(SIGKILLED_EXIT),
    to: { kind: "settled", seat: SEAT, exit: SIGKILLED_EXIT },
    effects: [{ kind: "publishExit", exit: SIGKILLED_EXIT }, { kind: "closeScreen" }],
  },
  {
    name: "killing, leaderVanished, its stop answered gone, no scope: stamp faultTruncated, publish no exit code or signal",
    from: killing({ scope: undefined, attempts: 1, isConfirmed: true }),
    event: { kind: "leaderVanished" },
    to: { kind: "settled", seat: SEAT, exit: UNOBSERVED_EXIT },
    effects: [
      { kind: "stampEpisode", reason: "faultTruncated", cause: VANISHED_CAUSE },
      { kind: "publishExit", exit: UNOBSERVED_EXIT },
      { kind: "closeScreen" },
    ],
  },
  {
    name: "killing, processExited before the stop answers, no scope: wait for it, deferring the exit's stamp as a candidate a landed stop turns into killed",
    from: killing({ scope: undefined, attempts: 1, isConfirmed: false }),
    event: exited(HUNG_UP_EXIT),
    to: awaiting({
      exit: HUNG_UP_EXIT,
      deferredStamp: { reason: "signaled", cause: undefined },
      attempts: 1,
      isKillUnconfirmed: true,
      isBare: true,
    }),
    effects: [],
  },
  {
    name: "killing, processExited by SIGKILL before the stop answers, no scope: the candidate is killed already, as the exit proves",
    from: killing({ scope: undefined, attempts: 1, isConfirmed: false }),
    event: exited(SIGKILLED_EXIT),
    to: awaiting({
      exit: SIGKILLED_EXIT,
      deferredStamp: { reason: "killed", cause: undefined },
      attempts: 1,
      isKillUnconfirmed: true,
      isBare: true,
    }),
    effects: [],
  },
  {
    name: "exitedAwaitingScope after a kill, scopeStopped as landed, no scope: the kill is proved, so stamp killed, publish the exit",
    from: awaiting({
      exit: HUNG_UP_EXIT,
      deferredStamp: { reason: "signaled", cause: undefined },
      attempts: 1,
      isKillUnconfirmed: true,
      isBare: true,
    }),
    event: STOPPED,
    to: { kind: "settled", seat: SEAT, exit: HUNG_UP_EXIT },
    effects: [KILLED_STAMP, { kind: "publishExit", exit: HUNG_UP_EXIT }, { kind: "closeScreen" }],
  },
  {
    name: "live, killRequested, a Stop by episode already delivered, no scope: that Stop was the seat's first stop, so stamp killed at once and send nothing",
    from: liveBare,
    event: { kind: "killRequested", isAlreadyDelivered: true },
    to: killing({ scope: undefined, attempts: 1, isConfirmed: true, isStamped: true }),
    effects: [KILLED_STAMP, { kind: "revokeToken" }],
  },
  {
    name: "killing, scopeStopped as landed, no scope: the stop ended the leader, so stamp killed now, since the exit may never be observed",
    from: killing({ scope: undefined, attempts: 1, isConfirmed: false }),
    event: STOPPED,
    to: killing({ scope: undefined, attempts: 1, isConfirmed: true, isStamped: true }),
    effects: [KILLED_STAMP],
  },
  {
    name: "killing, scopeStopFailed below the limit, no scope: signal the leader, schedule its next stop",
    from: killing({ scope: undefined, attempts: 1, isConfirmed: false }),
    event: { kind: "scopeStopFailed", reason: "timeout" },
    to: killing({ scope: undefined, attempts: 2, isConfirmed: false }),
    effects: [
      { kind: "killProcess" },
      { kind: "scheduleScopeStop", scope: undefined, attempt: 2, delayMs: 2000 },
    ],
  },
  {
    name: "killing, scopeStopFailed at the limit, no scope: stuck with the leader it still has",
    from: killing({ scope: undefined, attempts: 5, isConfirmed: false }),
    event: { kind: "scopeStopFailed", reason: "timeout" },
    to: { kind: "stuck", seat: SEAT, pid: LEADER_PID, scope: undefined, exit: UNOBSERVED_EXIT },
    effects: [
      { kind: "stampEpisode", reason: "faultTruncated", cause: undefined },
      { kind: "publishExit", exit: UNOBSERVED_EXIT },
      { kind: "closeScreen" },
    ],
  },
];
