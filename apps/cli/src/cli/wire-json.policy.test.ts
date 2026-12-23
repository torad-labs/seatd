import { describe, expect, test } from "bun:test";
import type { RecoverResult, StartResult } from "@seatd/protocol/verb-results-lifecycle";
import type { DeliveryStatusResult } from "@seatd/protocol/verb-results-messaging";
import type { StatusResult } from "@seatd/protocol/verb-results-status";
import { commandOf } from "./_command-line-fixtures.ts";
import {
  deliveryRowWire,
  readScreenWire,
  recoverWire,
  startedWire,
  statusWire,
  stoppedWire,
  whoamiWire,
} from "./wire-json.policy.ts";

const SEAT_TOKEN = "this-seat-token-must-never-reach-the-wire";

describe("--json speaks the wire's names for a started seat", () => {
  test("a started seat never carries its token, and with no extension on carries no field of one", () => {
    const started: StartResult = {
      seat: "b",
      pid: 41,
      token: SEAT_TOKEN,
      extensionFields: [],
      isWakeSent: true,
      warnings: ["note"],
    };
    const wire = startedWire(started);
    expect(JSON.stringify(wire)).toBe('{"seat":"b","pid":41,"wakeSent":true,"warnings":["note"]}');
    expect(JSON.stringify(wire)).not.toContain(SEAT_TOKEN);
  });

  test("an extension's fields follow under the keys the daemon sent, in its order", () => {
    const started: StartResult = {
      seat: "b",
      pid: 41,
      token: SEAT_TOKEN,
      extensionFields: [
        ["probeId", "p-1"],
        ["__proto__", "p"],
      ],
      isWakeSent: false,
      warnings: [],
    };
    const wire = startedWire(started);
    expect(JSON.stringify(wire)).toBe(
      '{"seat":"b","pid":41,"wakeSent":false,"warnings":[],"probeId":"p-1","__proto__":"p"}',
    );
    expect(Object.getPrototypeOf(wire)).toBe(Object.prototype);
  });
});

test("readScreen distinguishes a blank frame from an unchanged screen with the same hash", () => {
  expect(stoppedWire({ isKilled: false })).toEqual({ killed: false });
  const hash = "9f2c";
  expect(readScreenWire({ frame: "", hash })).toStrictEqual({ frame: "", hash });
  expect(commandOf("read-screen", "b", "--since", hash)).toEqual({
    name: "readScreen",
    seat: "b",
    sinceHash: hash,
  });
  expect(readScreenWire({ isUnchanged: true, hash })).toStrictEqual({ unchanged: true, hash });
});

describe("--json speaks the wire's names for an outbox row", () => {
  test("an outbox row keeps every column, with null where the column is unset", () => {
    const row: DeliveryStatusResult = {
      messageId: "m1",
      sender: "host",
      recipient: "b",
      text: "host: hi",
      normalizedHash: "abc",
      idempotencyKey: undefined,
      state: "failed",
      attempts: 1,
      failureReason: "modal-held",
      baselineBytes: undefined,
      priorMatches: 0,
      enqueuedAt: 10,
      updatedAt: 20,
      lastCheck: undefined,
      route: "terminal",
      failureKind: "unknown",
    };
    expect(deliveryRowWire(row)).toEqual({
      messageId: "m1",
      sender: "host",
      recipient: "b",
      text: "host: hi",
      normalizedHash: "abc",
      idempotencyKey: null,
      state: "failed",
      attempts: 1,
      failureReason: "modal-held",
      baselineBytes: null,
      priorMatches: 0,
      enqueuedAt: 10,
      updatedAt: 20,
      lastCheck: null,
      route: "terminal",
      failureKind: null,
    });
  });
});

describe("--json speaks the wire's names for a row's route and failure kind", () => {
  test("the route and the failure's kind are the daemon's, and null where it named none", () => {
    const row: DeliveryStatusResult = {
      messageId: "m3",
      sender: "host",
      recipient: "b",
      text: "host: hi",
      normalizedHash: "abc",
      idempotencyKey: undefined,
      state: "failed",
      attempts: 0,
      failureReason: "draft in the input box: nothing pasted",
      baselineBytes: undefined,
      priorMatches: 0,
      enqueuedAt: 10,
      updatedAt: 20,
      lastCheck: undefined,
      route: "terminal",
      failureKind: "draft-in-input",
    };
    expect(deliveryRowWire(row)).toMatchObject({ route: "terminal", failureKind: "draft-in-input" });
    expect(deliveryRowWire({ ...row, route: "unknown", failureKind: "unknown" })).toMatchObject({
      route: null,
      failureKind: null,
    });
  });
});

describe("--json speaks the wire's names for an unconfirmed outbox row", () => {
  test("an unconfirmed outbox row says why the daemon's last look at the transcript left it so", () => {
    const row: DeliveryStatusResult = {
      messageId: "m2",
      sender: "host",
      recipient: "b",
      text: "host: hi",
      normalizedHash: "abc",
      idempotencyKey: "k",
      state: "unverifiable",
      attempts: 1,
      failureReason: undefined,
      baselineBytes: 512,
      priorMatches: 0,
      enqueuedAt: 10,
      updatedAt: 20,
      lastCheck: "transcript-unreadable",
      route: "terminal",
      failureKind: "unknown",
    };
    const wire = deliveryRowWire(row);
    expect(wire.lastCheck).toBe("transcript-unreadable");
    expect(JSON.parse(JSON.stringify(wire))).toMatchObject({
      state: "unverifiable",
      lastCheck: "transcript-unreadable",
    });
  });
});

describe("--json speaks the wire's names for a recovery", () => {
  test("a recovery carries each recovered seat's wake", () => {
    const recovered: RecoverResult = {
      recovered: [
        { seat: "a", pid: 10, isWakeSent: true },
        { seat: "b", pid: 11, isWakeSent: false },
      ],
      failed: [{ seat: "d", reason: "spawn failed" }],
    };
    expect(recoverWire(recovered)).toEqual({
      recovered: [
        { seat: "a", pid: 10, wakeSent: true },
        { seat: "b", pid: 11, wakeSent: false },
      ],
      failed: [{ seat: "d", reason: "spawn failed" }],
    });
  });

  test("a recovered seat whose start warned carries its warnings, and one that did not carries no key", () => {
    const recovered: RecoverResult = {
      recovered: [
        { seat: "a", pid: 10, isWakeSent: true, warnings: ["sessionNotRecordedWarning"] },
        { seat: "b", pid: 11, isWakeSent: false },
      ],
      failed: [],
    };
    const wire = recoverWire(recovered);
    expect(wire).toEqual({
      recovered: [
        { seat: "a", pid: 10, wakeSent: true, warnings: ["sessionNotRecordedWarning"] },
        { seat: "b", pid: 11, wakeSent: false },
      ],
      failed: [],
    });
    expect(JSON.stringify(wire)).not.toContain('"pid":11,"wakeSent":false,"warnings"');
  });
});

/** A status from the daemon with nothing for its screen or episode. */
const status: StatusResult = {
  seat: "b",
  process: { pid: 7, hasExited: false, exitCode: undefined, signal: undefined },
  processSource: "process",
  screen: undefined,
  screenSource: "none",
  episode: undefined,
  episodeSource: "none",
  declaration: { provider: "claude", workDir: "/w", model: undefined, effort: "high" },
  declarationSource: "declaration",
  lastAssistant: { text: "No status available for b.", source: "none" },
};

describe("--json speaks the wire's names for a status", () => {
  test("status names the source of every section and nulls the ones the daemon had nothing for", () => {
    expect(statusWire(status)).toEqual({
      seat: "b",
      process: { pid: 7, hasExited: false, exitCode: null, signal: null },
      processSource: "process",
      screen: null,
      screenSource: "none",
      episode: null,
      episodeSource: "none",
      declaration: { provider: "claude", workDir: "/w", model: null, effort: "high" },
      declarationSource: "declaration",
      lastAssistant: { text: "No status available for b.", source: "none" },
      work: null,
      launch: null,
    });
  });

  test("a screen missing output keeps its flag under the daemon's key, and a whole screen carries none", () => {
    expect(statusWire({ ...status, screen: { hash: "9f2c", isIncomplete: true } }).screen).toEqual({
      hash: "9f2c",
      isIncomplete: true,
    });
    expect(statusWire({ ...status, screen: { hash: "9f2c" } }).screen).toEqual({ hash: "9f2c" });
  });

  test("a damaged declaration keeps activity evidence, with work and launch still last", () => {
    const launch = {
      argv: ["/usr/bin/claude", "--print"],
      isArgvCut: false,
      workDir: "/w",
      requester: "seat:lead-a",
      startedAt: 1_795_000_000_000,
    };
    const wire = statusWire({
      ...status,
      work: "feature/staged-checks",
      launch,
      declaration: undefined,
      declarationSource: "damaged",
      activity: { state: "waiting", source: "profile", observedAt: 3000, lastOutputAt: undefined },
    });
    expect(Object.entries(wire).slice(-2)).toEqual([
      ["work", "feature/staged-checks"],
      ["launch", launch],
    ]);
    expect(wire).toMatchObject({ declaration: null, declarationSource: "damaged" });
    expect(wire.activity).toEqual({
      state: "waiting",
      source: "profile",
      observedAt: 3000,
      lastOutputAt: null,
    });
  });
});

describe("--json speaks the wire's names for whoami", () => {
  test("the caller's kind follows its seat field when the daemon named it, and is left out when it did not", () => {
    expect(JSON.stringify(whoamiWire({ seat: "host", kind: "seat" }))).toBe('{"seat":"host","kind":"seat"}');
    expect(JSON.stringify(whoamiWire({ seat: "host" }))).toBe('{"seat":"host"}');
  });
});

describe("--json speaks the wire's names for a seat's pressure", () => {
  test("a seat's pressure follows launch under the daemon's keys, and a quiet seat carries none", () => {
    const pressed = statusWire({
      ...status,
      pressure: {
        inputBlocked: "holderBacklogged",
        inputRefused: [{ reason: "holderBacklogged", count: 3 }],
        outputGaps: 1,
      },
    });
    expect(pressed.pressure).toEqual({
      inputBlocked: "holderBacklogged",
      inputRefused: { holderBacklogged: 3 },
      outputGaps: 1,
    });
    expect(Object.keys(pressed).at(-1)).toBe("pressure");
    expect(statusWire(status)).not.toHaveProperty("pressure");
  });
});
