import { describe, expect, test } from "bun:test";
import {
  booting,
  bound,
  CRASH_EFFECTS,
  crashed,
  DRAIN_EFFECTS,
  draining,
  ERROR,
  finalizing,
  leased,
  quiesced,
  type Row,
  ready,
  recovered,
  SCANNED,
  SIGINT,
  SIGTERM,
  stoppedClean,
  stoppedFailed,
  TOKEN_WRITTEN,
} from "./_daemon-lifecycle-fixtures.ts";
import type { DaemonLifecycleEvent, DaemonState } from "./daemon.types.ts";
import { transitionDaemon } from "./daemon-lifecycle.machine.ts";

// One row per row of 06-state-machines.md section 2, in its order. "any" and the two-state rows
// expand to each state they name.
const tableRows: readonly Row[] = [
  {
    name: "booting, configLoaded: leased, take the lease and start the foreign scope scan",
    from: booting,
    event: { kind: "configLoaded" },
    to: leased,
    effects: [{ kind: "scanForeignScopes" }, { kind: "takeLease" }],
  },
  {
    name: "leased, leaseRefused: stopped, exit 1",
    from: leased,
    event: { kind: "leaseRefused", reason: "live peer" },
    to: stoppedFailed,
    effects: [{ kind: "exit", code: 1 }],
  },
  {
    name: "leased, listening: bound, run recovery",
    from: leased,
    event: { kind: "listening" },
    to: bound,
    effects: [{ kind: "recover" }],
  },
  {
    name: "bound, recoveryDone: recovered, write the host token",
    from: bound,
    event: { kind: "recoveryDone", recoveredEpisodes: 3 },
    to: recovered,
    effects: [{ kind: "writeHostToken" }],
  },
  {
    name: "recovered, hostTokenWritten after foreignScopesScanned: ready, READY=1, start the heartbeat, resume the drained seats",
    from: { kind: "recovered", startup: SCANNED },
    event: { kind: "hostTokenWritten" },
    to: ready,
    effects: [{ kind: "notifyReady" }, { kind: "startHeartbeat" }, { kind: "resumeDrainedSeats" }],
  },
  {
    name: "recovered, foreignScopesScanned after hostTokenWritten: ready, READY=1, start the heartbeat, resume the drained seats",
    from: { kind: "recovered", startup: TOKEN_WRITTEN },
    event: { kind: "foreignScopesScanned" },
    to: ready,
    effects: [{ kind: "notifyReady" }, { kind: "startHeartbeat" }, { kind: "resumeDrainedSeats" }],
  },
  {
    name: "ready, quiesceRequested: quiesced, refuse other verbs, wait up to 5 s for in-flight work",
    from: ready,
    event: { kind: "quiesceRequested" },
    to: quiesced,
    effects: [{ kind: "refuseVerbs" }, { kind: "awaitInFlight", deadlineMs: 5000 }],
  },
  {
    name: "ready, shutdownSignal: draining, close admission, arm the 15 s force exit, drain",
    from: ready,
    event: SIGTERM,
    to: draining,
    effects: DRAIN_EFFECTS,
  },
  {
    name: "quiesced, shutdownSignal: draining, close admission, arm the 15 s force exit, drain",
    from: quiesced,
    event: SIGINT,
    to: draining,
    effects: DRAIN_EFFECTS,
  },
  {
    name: "draining, drained with every seat settled: finalizing, write the graceful mark, close the server, release the lease",
    from: draining,
    event: { kind: "drained", unsettled: 0 },
    to: finalizing,
    effects: [{ kind: "markGraceful" }, { kind: "closeServer" }, { kind: "releaseLease" }],
  },
  {
    name: "draining, drained with a seat unsettled: finalizing, close the server, release the lease, no graceful mark",
    from: draining,
    event: { kind: "drained", unsettled: 1 },
    to: finalizing,
    effects: [{ kind: "closeServer" }, { kind: "releaseLease" }],
  },
  {
    name: "draining, forceDeadline: stopped, exit 0 with no graceful mark",
    from: draining,
    event: { kind: "forceDeadline" },
    to: stoppedClean,
    effects: [{ kind: "exit", code: 0 }],
  },
  {
    name: "finalizing, finalized: stopped, exit 0",
    from: finalizing,
    event: { kind: "finalized" },
    to: stoppedClean,
    effects: [{ kind: "exit", code: 0 }],
  },
  {
    name: "finalizing, forceDeadline: stopped, exit 0 so a held socket cannot stall the exit",
    from: finalizing,
    event: { kind: "forceDeadline" },
    to: stoppedClean,
    effects: [{ kind: "exit", code: 0 }],
  },
  ...[booting, leased, bound, recovered, ready, quiesced, draining, finalizing].map(
    (from): Row => ({
      name: `${from.kind}, uncaughtError: crashed, stamp faultTruncated, kill all, exit 1, no mark`,
      from,
      event: ERROR,
      to: crashed,
      effects: CRASH_EFFECTS,
    }),
  ),
  {
    name: "ready, heartbeatFailed: ready, stop heartbeats so systemd's watchdog restarts the unit",
    from: ready,
    event: { kind: "heartbeatFailed", reason: "systemd-notify exited 1" },
    to: ready,
    effects: [{ kind: "stopHeartbeat" }],
  },
];

describe("daemon lifecycle machine", () => {
  for (const row of tableRows) {
    test(`${row.name}`, () => {
      expect(transitionDaemon(row.from, row.event)).toEqual({ state: row.to, effects: row.effects });
    });
  }

  test("a clean start then a clean stop runs every step once, in order", () => {
    const events: readonly DaemonLifecycleEvent[] = [
      { kind: "configLoaded" },
      { kind: "listening" },
      { kind: "foreignScopesScanned" },
      { kind: "recoveryDone", recoveredEpisodes: 0 },
      { kind: "hostTokenWritten" },
      SIGTERM,
      SIGINT,
      { kind: "drained", unsettled: 0 },
      { kind: "finalized" },
    ];
    let state: DaemonState = booting;
    const kinds: string[] = [];
    for (const event of events) {
      const { state: nextState, effects } = transitionDaemon(state, event);
      state = nextState;
      kinds.push(...effects.map((effect) => effect.kind));
    }
    expect(state).toEqual(stoppedClean);
    expect(kinds).toEqual([
      "scanForeignScopes",
      "takeLease",
      "recover",
      "writeHostToken",
      "notifyReady",
      "startHeartbeat",
      "resumeDrainedSeats",
      ...DRAIN_EFFECTS.map((effect) => effect.kind),
      "rejected",
      "markGraceful",
      "closeServer",
      "releaseLease",
      "exit",
    ]);
  });
});
