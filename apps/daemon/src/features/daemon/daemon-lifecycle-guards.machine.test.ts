import { describe, expect, test } from "bun:test";
import {
  booting,
  bound,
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
  rejection,
  SCANNED,
  SIGTERM,
  stopped,
  TOKEN_WRITTEN,
} from "./_daemon-lifecycle-fixtures.ts";
import { transitionDaemon } from "./daemon-lifecycle.machine.ts";

// Guards' other sides and rows the table leaves to the legacy (Main.kt).
const guardRows: readonly Row[] = [
  {
    name: "leased, foreignScopesScanned: remembered for later, since the scan runs beside the start",
    from: leased,
    event: { kind: "foreignScopesScanned" },
    to: { kind: "leased", startup: SCANNED },
    effects: [],
  },
  {
    name: "bound, foreignScopesScanned: remembered for later",
    from: bound,
    event: { kind: "foreignScopesScanned" },
    to: { kind: "bound", startup: SCANNED },
    effects: [],
  },
  {
    name: "bound, recoveryDone after an early scan: recovered keeps the scan's result",
    from: { kind: "bound", startup: SCANNED },
    event: { kind: "recoveryDone" },
    to: { kind: "recovered", startup: SCANNED },
    effects: [{ kind: "writeHostToken" }],
  },
  {
    name: "recovered, hostTokenWritten before the scan settles: waits, no READY=1 yet (Main.kt:1351-1371)",
    from: recovered,
    event: { kind: "hostTokenWritten" },
    to: { kind: "recovered", startup: TOKEN_WRITTEN },
    effects: [],
  },
  {
    name: "recovered, foreignScopesScanned before the host token: waits",
    from: recovered,
    event: { kind: "foreignScopesScanned" },
    to: { kind: "recovered", startup: SCANNED },
    effects: [],
  },
  {
    name: "booting, shutdownSignal: stopped, exit 0, nothing to drain",
    from: booting,
    event: SIGTERM,
    to: stopped,
    effects: [{ kind: "exit", code: 0 }],
  },
  {
    name: "leased, shutdownSignal: stopped, exit 0, no graceful mark before recovery",
    from: leased,
    event: SIGTERM,
    to: stopped,
    effects: [{ kind: "exit", code: 0 }],
  },
  {
    name: "bound, shutdownSignal: stopped, exit 0, so the previous run is still recovered next start",
    from: bound,
    event: SIGTERM,
    to: stopped,
    effects: [{ kind: "exit", code: 0 }],
  },
  {
    name: "recovered, shutdownSignal: draining, as from ready (Main.kt:1305-1315 handles signals from startup on)",
    from: recovered,
    event: SIGTERM,
    to: draining,
    effects: DRAIN_EFFECTS,
  },
];

// The first signal and the first error only, and everything else that does not apply.
const rejectionRows: readonly Row[] = [
  rejection(draining, SIGTERM),
  rejection(crashed, ERROR),
  rejection(stopped, ERROR),
  rejection(crashed, SIGTERM),
  rejection(stopped, { kind: "configLoaded" }),
  rejection(quiesced, { kind: "quiesceRequested" }),
  rejection(booting, { kind: "listening" }),
  rejection(leased, { kind: "recoveryDone" }),
  rejection(bound, { kind: "hostTokenWritten" }),
  rejection({ kind: "recovered", startup: SCANNED }, { kind: "foreignScopesScanned" }),
  rejection(ready, { kind: "configLoaded" }),
  rejection(ready, { kind: "drained", unsettled: 0 }),
  rejection(draining, { kind: "quiesceRequested" }),
  rejection(draining, { kind: "finalized" }),
  rejection(finalizing, { kind: "drained", unsettled: 0 }),
  rejection(finalizing, SIGTERM),
  rejection(finalizing, { kind: "quiesceRequested" }),
  rejection(ready, { kind: "finalized" }),
];

describe("daemon lifecycle machine guards and rejections", () => {
  for (const row of [...guardRows, ...rejectionRows]) {
    test(`${row.name}`, () => {
      expect(transitionDaemon(row.from, row.event)).toEqual({ state: row.to, effects: row.effects });
    });
  }
});
