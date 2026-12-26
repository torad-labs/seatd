import { describe, expect, test } from "bun:test";
import { connectTo, startFleetDaemon, startRecordingDaemon } from "./_fake-daemon.ts";

/** The fleet verbs for messages and a seat's status, against a daemon that speaks protocol 1 by hand. */

describe("a message queued", () => {
  test("a message is queued, and its delivery is read back as the outbox row", async () => {
    const row = {
      messageId: "m-1",
      sender: "host",
      recipient: "builder-a",
      text: "host: hello there",
      normalizedHash: "abc123",
      idempotencyKey: "k-1",
      state: "confirmed",
      attempts: 1,
      failureReason: null,
      baselineBytes: 2048,
      priorMatches: 0,
      enqueuedAt: 1_760_700_000_000,
      updatedAt: 1_760_700_001_000,
      lastCheck: null,
    } as const;
    const { daemon, seen } = startFleetDaemon([
      { ok: true, result: { messageId: "m-1", state: "queued" } },
      { ok: true, result: row },
    ]);
    const client = await connectTo(daemon);

    expect(
      await client.sendMessage({ seat: "builder-a", text: "hello  there", idempotencyKey: "k-1" }),
    ).toEqual({ ok: true, value: { messageId: "m-1", state: "queued" } });
    expect(await client.deliveryStatus("m-1")).toEqual({
      ok: true,
      // The row as the daemon sent it, its nulls unset, and no route or failure kind, which this daemon never named.
      value: {
        ...row,
        failureReason: undefined,
        lastCheck: undefined,
        route: "unknown",
        failureKind: "unknown",
        waitsFor: "unknown",
      },
    });

    expect(seen).toEqual([
      {
        verb: "sendMessage",
        args: { seat: "builder-a", text: "hello  there", idempotencyKey: "k-1" },
      },
      { verb: "deliveryStatus", args: { messageId: "m-1" } },
    ]);

    client.close();
    daemon.stop();
  });
});

test("a message is taken back only from a daemon that says it can", async () => {
  const { daemon, seen } = startRecordingDaemon(
    [{ ok: true, result: { messageId: "m-1", withdrawn: true } }],
    {
      ok: true,
      result: {
        authenticated: true,
        protocolVersion: 1,
        capabilities: ["message-withdrawal-v1"],
        writeEnc: [],
      },
    },
  );
  const client = await connectTo(daemon);
  expect(await client.withdrawMessage("m-1")).toEqual({ ok: true, value: { messageId: "m-1" } });
  expect(seen).toEqual([{ verb: "withdrawMessage", args: { messageId: "m-1" } }]);
  client.close();
  daemon.stop();

  const older = startFleetDaemon([]);
  const before = await connectTo(older.daemon);
  expect(await before.withdrawMessage("m-1")).toMatchObject({
    ok: false,
    error: { kind: "refused", reason: "daemon does not advertise message-withdrawal-v1" },
  });
  expect(older.seen).toEqual([]);
  before.close();
  older.daemon.stop();
});

const waiting = {
  messageId: "m-2",
  sender: "host",
  recipient: "builder-a",
  text: "host: hello there",
  normalizedHash: "abc123",
  idempotencyKey: null,
  state: "actuated",
  attempts: 1,
  failureReason: null,
  baselineBytes: 2048,
  priorMatches: 0,
  enqueuedAt: 1_760_700_000_000,
  updatedAt: 1_760_700_002_000,
  lastCheck: "transcript-unreadable",
};

describe("a delivery from a daemon newer than this build", () => {
  test("non-string states fail only that send, while future strings degrade independently on retry", async () => {
    const { daemon } = startFleetDaemon([
      { ok: true, result: { messageId: "m-1", state: 7 } },
      { ok: true, result: { alive: true } },
      { ok: true, result: { messageId: "m-2", state: "delivered", queuePosition: 3 } },
      { ok: true, result: { ...waiting, state: "cancelled", cancelledBy: "host" } },
      { ok: true, result: { ...waiting, lastCheck: "looked fine" } },
      { ok: true, result: { ...waiting, lastCheck: "transcript-missing" } },
    ]);
    const client = await connectTo(daemon);
    try {
      expect(await client.sendMessage({ seat: "builder-a", text: "hi" })).toEqual({
        ok: false,
        error: { kind: "protocol", reason: "reply has no valid state" },
      });
      expect(client.isOpen).toBe(true);
      expect(await client.alive("builder-a")).toEqual({ ok: true, value: { isAlive: true } });
      expect(await client.sendMessage({ seat: "builder-a", text: "hi" })).toEqual({
        ok: true,
        value: { messageId: "m-2", state: "unknown" },
      });
      expect(await client.deliveryStatus("m-2")).toMatchObject({
        ok: true,
        value: { state: "unknown", attempts: 1, lastCheck: "transcript-unreadable" },
      });
      expect(await client.deliveryStatus("m-2")).toMatchObject({
        ok: true,
        value: { state: "actuated", lastCheck: "unknown" },
      });
      expect(await client.deliveryStatus("m-2")).toMatchObject({
        ok: true,
        value: { state: "actuated", lastCheck: "transcript-missing" },
      });
      expect(client.isOpen).toBe(true);
    } finally {
      client.close();
      daemon.stop();
    }
  });
});

const status = {
  seat: "builder-a",
  process: { pid: 1234, hasExited: false, exitCode: null, signal: null },
  processSource: "process",
  screen: { hash: "9f2c" },
  screenSource: "screen",
  episode: null,
  episodeSource: "none",
  declaration: { provider: "claude", workDir: "/home/m/x", model: null, effort: "high" },
  declarationSource: "declaration",
  lastAssistant: { text: "$ ls", source: "screen" },
};

describe("a status", () => {
  test("a status names each source; a later status with new sources degrades without stale values", async () => {
    const { daemon, seen } = startFleetDaemon([
      { ok: true, result: status },
      {
        ok: true,
        result: {
          ...status,
          process: { ...status.process, cpuMillis: 9 },
          processSource: "supervisor",
          screenSource: "tmux",
          episodeSource: "ledger",
          declaration: null,
          declarationSource: "remote",
          lastAssistant: { text: "$ ls", source: "memory", confidence: 0.4 },
          addedLater: true,
        },
      },
      { ok: true, result: { alive: true } },
    ]);
    const client = await connectTo(daemon);

    expect(await client.status("builder-a")).toEqual({
      ok: true,
      value: {
        seat: "builder-a",
        process: { pid: 1234, hasExited: false, exitCode: undefined, signal: undefined },
        processSource: "process",
        screen: { hash: "9f2c" },
        screenSource: "screen",
        episode: undefined,
        episodeSource: "none",
        declaration: { provider: "claude", workDir: "/home/m/x", model: undefined, effort: "high" },
        declarationSource: "declaration",
        lastAssistant: { text: "$ ls", source: "screen" },
      },
    });
    expect(await client.status("builder-a")).toEqual({
      ok: true,
      value: {
        seat: "builder-a",
        process: { pid: 1234, hasExited: false, exitCode: undefined, signal: undefined },
        processSource: "unknown",
        screen: { hash: "9f2c" },
        screenSource: "unknown",
        episode: undefined,
        episodeSource: "unknown",
        declaration: undefined,
        declarationSource: "unknown",
        lastAssistant: { text: "$ ls", source: "unknown" },
      },
    });
    expect(seen).toEqual([
      { verb: "status", args: { seat: "builder-a" } },
      { verb: "status", args: { seat: "builder-a" } },
    ]);
    expect(await client.alive("builder-a")).toEqual({ ok: true, value: { isAlive: true } });

    client.close();
    daemon.stop();
  });
});

describe("the daemon's refusals", () => {
  test("a principal denial keeps its code; a subsequent unknown refusal keeps only its reason", async () => {
    const { daemon } = startFleetDaemon([
      {
        ok: false,
        error: "PRINCIPAL_DENIED",
        reason: "attach: principal is seat-scoped interactive — sendMessage is outside its verb set",
      },
      { ok: false, error: "RATE_LIMITED", reason: "slow down", retryAfterMs: 500 },
      { ok: true, result: { alive: true } },
    ]);
    const client = await connectTo(daemon);

    expect(await client.sendMessage({ seat: "builder-a", text: "hi" })).toEqual({
      ok: false,
      error: {
        kind: "refused",
        error: "PRINCIPAL_DENIED",
        reason: "attach: principal is seat-scoped interactive — sendMessage is outside its verb set",
      },
    });

    expect(await client.status("builder-a")).toEqual({
      ok: false,
      error: { kind: "refused", error: "unknown", reason: "slow down" },
    });
    expect(client.isOpen).toBe(true);
    expect(client.failure).toBeUndefined();
    expect(await client.alive("builder-a")).toEqual({ ok: true, value: { isAlive: true } });

    client.close();
    daemon.stop();
  });
});
