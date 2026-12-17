import {
  awaiting,
  CLEAN_EXIT,
  exited,
  GONE,
  HUNG_UP_EXIT,
  KILLED_STAMP,
  killing,
  liveBare,
  type Row,
  SCOPE,
  SEAT,
  SIG9_EXIT,
  SIGKILLED_EXIT,
  STOPPED,
  VANISHED_CAUSE,
} from "./_seat-lifecycle-states.ts";
import { HOLDER_ENDED_CAUSE, PROVEN_UNSEEN_EXIT, UNOBSERVED_EXIT } from "./seat.types.ts";

/**
 * What a kill may stamp. A request to kill is not a kill that landed, so `killed` is written only on proof: a scope stop
 * that ended the scope, a SIGKILL exit, or a Stop the process's own handle confirmed. Before that proof an exit stamps
 * what it shows, and a scope that never stops leaves faultTruncated the first stamp.
 */
export const killRows: readonly Row[] = [
  // A kill stamps `killed` only on proof it landed. Before that, an exit is evidence of what ended the process.
  {
    name: "killing, processExited by a signal other than SIGKILL, no scope: the exit is the evidence, so stamp signaled, not killed",
    from: killing({ scope: undefined, attempts: 0, isConfirmed: false }),
    event: exited(HUNG_UP_EXIT),
    to: { kind: "settled", seat: SEAT, exit: HUNG_UP_EXIT },
    effects: [
      { kind: "stampEpisode", reason: "signaled", cause: undefined },
      { kind: "publishExit", exit: HUNG_UP_EXIT },
      { kind: "closeScreen" },
    ],
  },
  {
    name: "killing, processExited naturally before the kill landed, no scope: stamp natural, never killed",
    from: killing({ scope: undefined, attempts: 0, isConfirmed: false }),
    event: exited(CLEAN_EXIT),
    to: { kind: "settled", seat: SEAT, exit: CLEAN_EXIT },
    effects: [
      { kind: "stampEpisode", reason: "natural", cause: undefined },
      { kind: "publishExit", exit: CLEAN_EXIT },
      { kind: "closeScreen" },
    ],
  },
  {
    name: "killing, processExited by SIG9, no scope: the number's spelling of SIGKILL proves the kill landed too",
    from: killing({ scope: undefined, attempts: 0, isConfirmed: false }),
    event: exited(SIG9_EXIT),
    to: { kind: "settled", seat: SEAT, exit: SIG9_EXIT },
    effects: [KILLED_STAMP, { kind: "publishExit", exit: SIG9_EXIT }, { kind: "closeScreen" }],
  },
  {
    name: "killing, processExited by exit code 137, no scope: a wrapper's report is no proof our kill landed, so stamp it as the classifier does",
    from: killing({ scope: undefined, attempts: 0, isConfirmed: false }),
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
    from: killing({ scope: undefined, attempts: 0, isConfirmed: false, isStamped: true }),
    event: exited(SIGKILLED_EXIT),
    to: { kind: "settled", seat: SEAT, exit: SIGKILLED_EXIT },
    effects: [{ kind: "publishExit", exit: SIGKILLED_EXIT }, { kind: "closeScreen" }],
  },
  {
    name: "killing, leaderVanished, no scope, nothing proved: stamp faultTruncated, publish no exit code or signal",
    from: killing({ scope: undefined, attempts: 0, isConfirmed: false }),
    event: { kind: "leaderVanished" },
    to: { kind: "settled", seat: SEAT, exit: UNOBSERVED_EXIT },
    effects: [
      { kind: "stampEpisode", reason: "faultTruncated", cause: VANISHED_CAUSE },
      { kind: "publishExit", exit: UNOBSERVED_EXIT },
      { kind: "closeScreen" },
    ],
  },
  {
    name: "killing, processExited before the scope stop answers: wait for the scope, deferring the exit's stamp as a candidate a landed stop turns into killed",
    from: killing({ scope: SCOPE, attempts: 2, isConfirmed: false }),
    event: exited(HUNG_UP_EXIT),
    to: awaiting({
      exit: HUNG_UP_EXIT,
      deferredStamp: { reason: "signaled", cause: undefined },
      attempts: 2,
      isKillUnconfirmed: true,
    }),
    effects: [],
  },
  {
    name: "killing, processExited naturally before the scope stop answers: the natural candidate waits for the scope to be proven empty",
    from: killing({ scope: SCOPE, attempts: 1, isConfirmed: false }),
    event: exited(CLEAN_EXIT),
    to: awaiting({
      exit: CLEAN_EXIT,
      deferredStamp: "natural",
      attempts: 1,
      isKillUnconfirmed: true,
    }),
    effects: [],
  },
  {
    name: "killing, processExited after the scope stop answered gone: nothing landed, so the exit's own stamp is written now",
    from: killing({ scope: SCOPE, attempts: 1, isConfirmed: true }),
    event: exited(CLEAN_EXIT),
    to: { kind: "settled", seat: SEAT, exit: CLEAN_EXIT },
    effects: [
      { kind: "stampEpisode", reason: "natural", cause: undefined },
      { kind: "publishExit", exit: CLEAN_EXIT },
      { kind: "closeScreen" },
    ],
  },
  {
    name: "killing, leaderVanished, scope stop landed: settled with the killed stamp it already wrote, publish no exit code or signal (Lifecycle.kt:1508-1531)",
    from: killing({ scope: SCOPE, attempts: 1, isConfirmed: true, isStamped: true }),
    event: { kind: "leaderVanished" },
    to: { kind: "settled", seat: SEAT, exit: UNOBSERVED_EXIT },
    effects: [{ kind: "publishExit", exit: UNOBSERVED_EXIT }, { kind: "closeScreen" }],
  },
  {
    name: "killing, leaderVanished, scope stop answered gone: nothing landed, stamp faultTruncated with the vanished cause",
    from: killing({ scope: SCOPE, attempts: 1, isConfirmed: true }),
    event: { kind: "leaderVanished" },
    to: { kind: "settled", seat: SEAT, exit: UNOBSERVED_EXIT },
    effects: [
      { kind: "stampEpisode", reason: "faultTruncated", cause: VANISHED_CAUSE },
      { kind: "publishExit", exit: UNOBSERVED_EXIT },
      { kind: "closeScreen" },
    ],
  },
  {
    name: "killing, its lost holder's leader's life ended, the stop answered gone: stamp faultTruncated with the holder's cause, publish the unobserved exit, its scope unproven empty",
    from: killing({ scope: SCOPE, attempts: 1, isConfirmed: true }),
    event: { kind: "leaderVanished", cause: HOLDER_ENDED_CAUSE, isLifeEnded: true },
    to: { kind: "settled", seat: SEAT, exit: UNOBSERVED_EXIT },
    effects: [
      { kind: "stampEpisode", reason: "faultTruncated", cause: HOLDER_ENDED_CAUSE },
      { kind: "publishExit", exit: UNOBSERVED_EXIT },
      { kind: "closeScreen" },
    ],
  },
  {
    name: "killing, its lost holder's leader's life ended after a stop emptied the scope: settled with its killed stamp, publish the proven unseen exit",
    from: killing({ scope: SCOPE, attempts: 1, isConfirmed: true, isStamped: true, isScopeEmptied: true }),
    event: { kind: "leaderVanished", cause: HOLDER_ENDED_CAUSE, isLifeEnded: true },
    to: { kind: "settled", seat: SEAT, exit: PROVEN_UNSEEN_EXIT },
    effects: [{ kind: "publishExit", exit: PROVEN_UNSEEN_EXIT }, { kind: "closeScreen" }],
  },
  {
    name: "killing, leaderVanished by its place after a stop emptied the scope, its life not proven ended: publish the unobserved exit",
    from: killing({ scope: SCOPE, attempts: 1, isConfirmed: true, isStamped: true, isScopeEmptied: true }),
    event: { kind: "leaderVanished" },
    to: { kind: "settled", seat: SEAT, exit: UNOBSERVED_EXIT },
    effects: [{ kind: "publishExit", exit: UNOBSERVED_EXIT }, { kind: "closeScreen" }],
  },
  {
    name: "killing, leaderVanished before the scope stop answers: name stays blocked until it does, with the faultTruncated candidate",
    from: killing({ scope: SCOPE, attempts: 2, isConfirmed: false }),
    event: { kind: "leaderVanished" },
    to: awaiting({
      exit: UNOBSERVED_EXIT,
      deferredStamp: { reason: "faultTruncated", cause: VANISHED_CAUSE },
      attempts: 2,
      isKillUnconfirmed: true,
    }),
    effects: [],
  },
  {
    name: "killing, processExited before the scope stop answers, already stamped by a hard cap: nothing is deferred and no kill is left unconfirmed",
    from: killing({ scope: SCOPE, attempts: 2, isConfirmed: false, isStamped: true }),
    event: exited(HUNG_UP_EXIT),
    to: awaiting({ exit: HUNG_UP_EXIT, deferredStamp: undefined, attempts: 2 }),
    effects: [],
  },
  {
    name: "killing, scopeStopped before the exit: the stop landed, so stamp killed now, since the exit may never be observed, and the scope is known empty",
    from: killing({ scope: SCOPE, attempts: 1, isConfirmed: false }),
    event: STOPPED,
    to: killing({ scope: SCOPE, attempts: 1, isConfirmed: true, isStamped: true, isScopeEmptied: true }),
    effects: [KILLED_STAMP],
  },
  {
    name: "killing, scopeStopped as gone before the exit: nothing was delivered, so remember it and stamp nothing",
    from: killing({ scope: SCOPE, attempts: 1, isConfirmed: false }),
    event: GONE,
    to: killing({ scope: SCOPE, attempts: 1, isConfirmed: true }),
    effects: [],
  },
  {
    name: "killing, scopeStopped after a hard cap stamped it: the hard cap's end stays, nothing is stamped again, and the scope is known empty",
    from: killing({ scope: SCOPE, attempts: 1, isConfirmed: false, isStamped: true }),
    event: STOPPED,
    to: killing({ scope: SCOPE, attempts: 1, isConfirmed: true, isStamped: true, isScopeEmptied: true }),
    effects: [],
  },
  {
    name: "killing, scopeStopFailed below the limit: signal the leader, schedule the next stop (Lifecycle.kt:1207-1217)",
    from: killing({ scope: SCOPE, attempts: 1, isConfirmed: false }),
    event: { kind: "scopeStopFailed", reason: "timeout" },
    to: killing({ scope: SCOPE, attempts: 2, isConfirmed: false }),
    effects: [
      { kind: "killProcess" },
      { kind: "scheduleScopeStop", scope: SCOPE, attempt: 2, delayMs: 2000 },
    ],
  },
  {
    name: "killing, scopeStopFailed at the limit: stuck, and faultTruncated is the first stamp since the kill never proved it landed, publish no exit code or signal",
    from: killing({ scope: SCOPE, attempts: 5, isConfirmed: false }),
    event: { kind: "scopeStopFailed", reason: "timeout" },
    to: { kind: "stuck", seat: SEAT, scope: SCOPE, exit: UNOBSERVED_EXIT },
    effects: [
      { kind: "stampEpisode", reason: "faultTruncated", cause: undefined },
      { kind: "publishExit", exit: UNOBSERVED_EXIT },
      { kind: "closeScreen" },
    ],
  },
  {
    name: "exitedAwaitingScope after a kill, scopeStopped as landed: the kill is proved, so the candidate gives way and killed is stamped",
    from: awaiting({
      exit: HUNG_UP_EXIT,
      deferredStamp: { reason: "signaled", cause: undefined },
      attempts: 2,
      isKillUnconfirmed: true,
    }),
    event: STOPPED,
    to: { kind: "settled", seat: SEAT, exit: HUNG_UP_EXIT },
    effects: [KILLED_STAMP, { kind: "publishExit", exit: HUNG_UP_EXIT }, { kind: "closeScreen" }],
  },
  {
    name: "exitedAwaitingScope after a kill, scopeStopped as gone: nothing landed, so the exit's own candidate is stamped",
    from: awaiting({
      exit: CLEAN_EXIT,
      deferredStamp: "natural",
      attempts: 1,
      isKillUnconfirmed: true,
    }),
    event: GONE,
    to: { kind: "settled", seat: SEAT, exit: CLEAN_EXIT },
    effects: [
      { kind: "stampEpisode", reason: "natural", cause: undefined },
      { kind: "publishExit", exit: CLEAN_EXIT },
      { kind: "closeScreen" },
    ],
  },
  {
    name: "exitedAwaitingScope after a natural exit with no kill, scopeStopped as landed: the natural stamp stands, never killed",
    from: awaiting({ exit: CLEAN_EXIT, deferredStamp: "natural", attempts: 1 }),
    event: STOPPED,
    to: { kind: "settled", seat: SEAT, exit: CLEAN_EXIT },
    effects: [
      { kind: "stampEpisode", reason: "natural", cause: undefined },
      { kind: "publishExit", exit: CLEAN_EXIT },
      { kind: "closeScreen" },
    ],
  },
  {
    name: "exitedAwaitingScope already stamped, scopeStopped: settled with no second stamp",
    from: awaiting({ exit: HUNG_UP_EXIT, deferredStamp: undefined, attempts: 2 }),
    event: STOPPED,
    to: { kind: "settled", seat: SEAT, exit: HUNG_UP_EXIT },
    effects: [{ kind: "publishExit", exit: HUNG_UP_EXIT }, { kind: "closeScreen" }],
  },
  {
    name: "exitedAwaitingScope after a kill, scopeStopFailed at the limit: stuck, and the unwritten candidate gives way to faultTruncated, the first stamp",
    from: awaiting({
      exit: HUNG_UP_EXIT,
      deferredStamp: { reason: "signaled", cause: undefined },
      attempts: 5,
      isKillUnconfirmed: true,
    }),
    event: { kind: "scopeStopFailed", reason: "timeout" },
    to: { kind: "stuck", seat: SEAT, scope: SCOPE, exit: HUNG_UP_EXIT },
    effects: [
      { kind: "stampEpisode", reason: "faultTruncated", cause: undefined },
      { kind: "publishExit", exit: HUNG_UP_EXIT },
      { kind: "closeScreen" },
    ],
  },
  {
    name: "live, killRequested, Stop already delivered by the process's exact handle, no scope: stamp killed at once, send nothing",
    from: liveBare,
    event: { kind: "killRequested", isAlreadyDelivered: true },
    to: killing({ scope: undefined, attempts: 0, isConfirmed: false, isStamped: true }),
    effects: [KILLED_STAMP, { kind: "revokeToken" }],
  },
];
