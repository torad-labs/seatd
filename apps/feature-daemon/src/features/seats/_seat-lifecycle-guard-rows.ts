import {
  absent,
  adopted,
  awaiting,
  exited,
  killing,
  liveBare,
  liveScoped,
  type Row,
  SCOPE,
  SEAT,
  SIGKILL_CAUSE,
  SPAWNED_AT,
  spawning,
  spawnRequested,
} from "./_seat-lifecycle-states.ts";
import { KILLED_EXIT } from "./seat.types.ts";

/** How long after the spawn a launch-failure exit lands, inside the launch window, in ms. */
const EARLY_EXIT_UPTIME_MS = 70;

// Guards' other sides and rows the table leaves to the legacy.
export const guardRows: readonly Row[] = [
  {
    name: "absent, spawnRequested, capacity full: stays absent, refused before trust is asked (Dispatch.kt:639-652)",
    from: absent,
    event: spawnRequested({ isCapacityOpen: false, isProviderTrusted: false }),
    to: absent,
    effects: [{ kind: "refuseSpawn", refusal: "capacityExhausted" }],
  },
  {
    name: "absent, spawnRequested, provider untrusted: stays absent, refused",
    from: absent,
    event: spawnRequested({ isCapacityOpen: true, isProviderTrusted: false }),
    to: absent,
    effects: [{ kind: "refuseSpawn", refusal: "providerUntrusted" }],
  },
  {
    name: "absent, adopted with no scope: live and bare, with the same two effects",
    from: absent,
    event: adopted(undefined),
    to: liveBare,
    effects: [{ kind: "restoreToken" }, { kind: "restoreScreen" }],
  },
  {
    name: "spawning, spawnSucceeded with no scope: live and bare, with the same three effects",
    from: spawning,
    event: { kind: "spawnSucceeded", at: SPAWNED_AT, pid: 4242, scope: undefined },
    to: liveBare,
    effects: [{ kind: "openEpisode" }, { kind: "openScreen" }, { kind: "extendEpisode" }],
  },
  {
    name: "live, processExited by a signal, has scope: stamped signaled at once, nothing deferred (SeatAttach.kt:357-377)",
    from: liveScoped,
    event: exited({ code: undefined, signal: "SIGTERM" }),
    to: awaiting({ exit: { code: undefined, signal: "SIGTERM" }, deferredStamp: undefined, attempts: 1 }),
    effects: [
      { kind: "revokeToken" },
      { kind: "stampEpisode", reason: "signaled", cause: undefined },
      { kind: "stopScope", scope: SCOPE, attempt: 1 },
    ],
  },
  {
    name: "live, processExited nonzero inside the launch window, no scope: stamped spawnFailed (SeatExitTruncation.kt:64-81)",
    from: liveBare,
    event: exited({ code: 203, signal: undefined }, SPAWNED_AT + EARLY_EXIT_UPTIME_MS),
    to: { kind: "settled", seat: SEAT, exit: { code: 203, signal: undefined } },
    effects: [
      { kind: "revokeToken" },
      {
        kind: "stampEpisode",
        reason: "spawnFailed",
        cause:
          "birth-death: nonzero exit inside the launch window (exitCode=203 uptimeMs=70) — " +
          "scope-wrapper/provider launch-failure class",
      },
      { kind: "publishExit", exit: { code: 203, signal: undefined } },
      { kind: "closeScreen" },
    ],
  },
  {
    name: "live, leaderVanished, no scope: settled at once, stamp faultTruncated, publish Exit",
    from: liveBare,
    event: { kind: "leaderVanished" },
    to: { kind: "settled", seat: SEAT, exit: { code: undefined, signal: "SIGKILL" } },
    effects: [
      { kind: "revokeToken" },
      { kind: "stampEpisode", reason: "faultTruncated", cause: SIGKILL_CAUSE },
      { kind: "publishExit", exit: { code: undefined, signal: "SIGKILL" } },
      { kind: "closeScreen" },
    ],
  },
  {
    name: "killing, processExited before the scope stop confirms: name stays blocked until it does (Lifecycle.kt:1098-1102)",
    from: killing({ scope: SCOPE, attempts: 2, isConfirmed: false }),
    event: exited({ code: undefined, signal: "SIGHUP" }),
    to: awaiting({ exit: KILLED_EXIT, deferredStamp: undefined, attempts: 2 }),
    effects: [],
  },
  {
    name: "killing, leaderVanished, scope stop confirmed: settled, publish Exit 137 SIGKILL, close the screen (Lifecycle.kt:1508-1531)",
    from: killing({ scope: SCOPE, attempts: 1, isConfirmed: true }),
    event: { kind: "leaderVanished" },
    to: { kind: "settled", seat: SEAT, exit: KILLED_EXIT },
    effects: [{ kind: "publishExit", exit: KILLED_EXIT }, { kind: "closeScreen" }],
  },
  {
    name: "killing, leaderVanished before the scope stop confirms: name stays blocked until it does",
    from: killing({ scope: SCOPE, attempts: 2, isConfirmed: false }),
    event: { kind: "leaderVanished" },
    to: awaiting({ exit: KILLED_EXIT, deferredStamp: undefined, attempts: 2 }),
    effects: [],
  },
  {
    name: "killing, scopeStopped before the exit: remembered, nothing to do yet",
    from: killing({ scope: SCOPE, attempts: 1, isConfirmed: false }),
    event: { kind: "scopeStopped" },
    to: killing({ scope: SCOPE, attempts: 1, isConfirmed: true }),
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
    name: "killing, scopeStopFailed at the limit: stuck, stamp faultTruncated, publish Exit 137 SIGKILL",
    from: killing({ scope: SCOPE, attempts: 5, isConfirmed: false }),
    event: { kind: "scopeStopFailed", reason: "timeout" },
    to: { kind: "stuck", seat: SEAT, scope: SCOPE, exit: KILLED_EXIT },
    effects: [
      { kind: "stampEpisode", reason: "faultTruncated", cause: undefined },
      { kind: "publishExit", exit: KILLED_EXIT },
      { kind: "closeScreen" },
    ],
  },
  {
    name: "exitedAwaitingScope after a kill, scopeStopped: settled with no second stamp",
    from: awaiting({ exit: KILLED_EXIT, deferredStamp: undefined, attempts: 2 }),
    event: { kind: "scopeStopped" },
    to: { kind: "settled", seat: SEAT, exit: KILLED_EXIT },
    effects: [{ kind: "publishExit", exit: KILLED_EXIT }, { kind: "closeScreen" }],
  },
];
