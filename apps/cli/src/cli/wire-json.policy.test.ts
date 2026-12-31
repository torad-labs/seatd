import { describe, expect, test } from "bun:test";
import type { RecoverResult, StartResult } from "@seatd/protocol/verb-results-lifecycle";
import type { DeliveryStatusResult } from "@seatd/protocol/verb-results-messaging";
import type { StatusResult } from "@seatd/protocol/verb-results-status";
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

test("a started seat omits its token and appends only the extensions supplied, in wire order", () => {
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
  const extended = startedWire({
    ...started,
    extensionFields: [
      ["probeId", "p-1"],
      ["__proto__", "p"],
    ],
    isWakeSent: false,
    warnings: [],
  });
  expect(JSON.stringify(extended)).toBe(
    '{"seat":"b","pid":41,"wakeSent":false,"warnings":[],"probeId":"p-1","__proto__":"p"}',
  );
  expect(Object.getPrototypeOf(extended)).toBe(Object.prototype);
});

describe("--json speaks the wire's names for the kill result and the screen", () => {
  test("the kill result has one key, and a blank frame is told from an unchanged screen with the same hash", () => {
    expect(stoppedWire({ isKilled: false })).toEqual({ killed: false });
    const hash = "9f2c";
    expect(readScreenWire({ frame: "hi", hash })).toStrictEqual({ frame: "hi", hash });
    expect(readScreenWire({ frame: "", hash })).toStrictEqual({ frame: "", hash });
    expect(readScreenWire({ isUnchanged: true, hash })).toStrictEqual({ unchanged: true, hash });
  });
});

const failed: DeliveryStatusResult = {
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
  waitsFor: "unknown",
};
test("outbox rows keep every column, including why confirmation failed, with null for unset values", () => {
  const row = failed;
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
    waitsFor: null,
  });
  const draft = {
    ...row,
    messageId: "m3",
    attempts: 0,
    failureReason: "draft in the input box: nothing pasted",
    failureKind: "draft-in-input",
  } as const;
  expect(deliveryRowWire(draft)).toMatchObject({ route: "terminal", failureKind: "draft-in-input" });
  const waiting = { ...row, state: "queued", failureReason: undefined, waitsFor: "draft-in-input" } as const;
  expect(deliveryRowWire(waiting)).toMatchObject({ failureKind: null, waitsFor: "draft-in-input" });
  expect(deliveryRowWire({ ...row, route: "unknown", failureKind: "unknown" })).toMatchObject({
    route: null,
    failureKind: null,
  });
  const wire = deliveryRowWire({
    ...row,
    messageId: "m2",
    idempotencyKey: "k",
    state: "unverifiable",
    failureReason: undefined,
    baselineBytes: 512,
    lastCheck: "transcript-unreadable",
  });
  expect(wire.lastCheck).toBe("transcript-unreadable");
  expect(JSON.parse(JSON.stringify(wire))).toMatchObject({
    state: "unverifiable",
    lastCheck: "transcript-unreadable",
    failureReason: null,
    idempotencyKey: "k",
    baselineBytes: 512,
  });
});

test("recovery carries failures and each seat's wake result, with warnings only where present", () => {
  const recovered: RecoverResult = {
    recovered: [
      { seat: "a", pid: 10, isWakeSent: true, warnings: ["sessionNotRecordedWarning"] },
      { seat: "b", pid: 11, isWakeSent: false },
    ],
    failed: [{ seat: "d", reason: "spawn failed" }],
  };
  const wire = recoverWire(recovered);
  expect(wire).toEqual({
    recovered: [
      { seat: "a", pid: 10, wakeSent: true, warnings: ["sessionNotRecordedWarning"] },
      { seat: "b", pid: 11, wakeSent: false },
    ],
    failed: [{ seat: "d", reason: "spawn failed" }],
  });
  expect(JSON.stringify(wire)).not.toContain('"pid":11,"wakeSent":false,"warnings"');
  expect(recoverWire({ ...recovered, failed: [] })).toEqual({ ...wire, failed: [] });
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

  expect(statusWire({ ...status, screen: { hash: "9f2c", isIncomplete: true } }).screen).toEqual({
    hash: "9f2c",
    isIncomplete: true,
  });
  expect(statusWire({ ...status, screen: { hash: "9f2c" } }).screen).toEqual({ hash: "9f2c" });
});

const launch = {
  argv: ["/usr/bin/claude", "--print"],
  isArgvCut: false,
  workDir: "/w",
  requester: "seat:lead-a",
  startedAt: 1_795_000_000_000,
};

test("work and launch follow legacy fields, with pressure and then a change of scope appended only when reported", () => {
  const running = { ...status, work: "feature/staged-checks", launch };
  const waiting = { state: "waiting", source: "profile", observedAt: 3000, lastOutputAt: undefined } as const;
  for (const result of [running, { ...running, activity: waiting }]) {
    expect(Object.entries(statusWire(result)).slice(-2)).toEqual([
      ["work", "feature/staged-checks"],
      ["launch", launch],
    ]);
  }
  const pressed = statusWire({
    ...running,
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
  const moved = statusWire({ ...running, pressure: { outputGaps: 1 }, hasChangedScope: true });
  expect(Object.entries(moved).slice(-2)).toEqual([
    ["pressure", { outputGaps: 1 }],
    ["changedScope", true],
  ]);
  expect(Object.keys(statusWire(status)).at(-1)).toBe("launch");
});

test("status keeps what the activity was judged from, with null for a figure the host did not give", () => {
  const evidence = {
    state: "unknown",
    reason: "Sleeping does not establish intent.",
    coverage: "tree",
    sampledAt: 3000,
    processCount: 1,
    cpuDeltaTicks: undefined,
    terminalInputCount: 0,
    uncertainties: ["Detached work may be unobserved."],
  } as const;
  const activity = { state: "working", source: "process", observedAt: 3000 } as const;
  const drewAt = 2000;
  for (const [lastOutputAt, printed] of [
    [drewAt, drewAt],
    [undefined, null],
  ] as const) {
    expect(statusWire({ ...status, activity: { ...activity, lastOutputAt, evidence } }).activity).toEqual({
      ...activity,
      lastOutputAt: printed,
      evidence: { ...evidence, cpuDeltaTicks: null },
    });
  }
});

test("a damaged declaration keeps activity evidence, with work and launch still last", () => {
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

  const silentWire = statusWire({
    ...status,
    work: "feature/staged-checks",
    launch,
    activity: { state: "working", source: "process", observedAt: 9000, lastOutputAt: 2000, silenceMs: 7000 },
    lastOutputAt: 2000,
    silenceMs: 7000,
  });
  expect(silentWire).toMatchObject({
    activity: {
      state: "working",
      source: "process",
      observedAt: 9000,
      lastOutputAt: 2000,
      silenceMs: 7000,
    },
    lastOutputAt: 2000,
    silenceMs: 7000,
  });
  expect(Object.entries(silentWire).slice(-2)).toEqual([
    ["work", "feature/staged-checks"],
    ["launch", launch],
  ]);
});

describe("--json speaks the wire's names for whoami", () => {
  test("the caller's kind follows its seat field when the daemon named it, and is left out when it did not", () => {
    expect(JSON.stringify(whoamiWire({ seat: "host", kind: "seat" }))).toBe('{"seat":"host","kind":"seat"}');
    expect(JSON.stringify(whoamiWire({ seat: "host" }))).toBe('{"seat":"host"}');
  });
});
