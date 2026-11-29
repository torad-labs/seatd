import { describe, expect, test } from "bun:test";
import { connectTo, startFleetDaemon } from "./_fake-daemon.ts";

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
    };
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
      value: {
        messageId: "m-1",
        sender: "host",
        recipient: "builder-a",
        text: "host: hello there",
        normalizedHash: "abc123",
        idempotencyKey: "k-1",
        state: "confirmed",
        attempts: 1,
        failureReason: undefined,
        baselineBytes: 2048,
        priorMatches: 0,
        enqueuedAt: 1_760_700_000_000,
        updatedAt: 1_760_700_001_000,
        lastCheck: undefined,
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

describe("a delivery read back", () => {
  test("a delivery still waiting carries why the daemon's last look could not confirm it", async () => {
    const { daemon } = startFleetDaemon([{ ok: true, result: waiting }]);
    const client = await connectTo(daemon);

    const read = await client.deliveryStatus("m-2");
    expect(read.ok && read.value.state).toBe("actuated");
    expect(read.ok && read.value.lastCheck).toBe("transcript-unreadable");

    client.close();
    daemon.stop();
  });
});

describe("a delivery from a daemon newer than this build", () => {
  test("a last check this build does not know reads as unknown, and the client goes on", async () => {
    const { daemon } = startFleetDaemon([
      { ok: true, result: { ...waiting, lastCheck: "looked fine" } },
      { ok: true, result: { ...waiting, lastCheck: "transcript-missing" } },
    ]);
    const client = await connectTo(daemon);

    const first = await client.deliveryStatus("m-2");
    expect(first.ok && first.value.lastCheck).toBe("unknown");
    expect(client.isOpen).toBe(true);
    const second = await client.deliveryStatus("m-2");
    expect(second.ok && second.value.lastCheck).toBe("transcript-missing");

    client.close();
    daemon.stop();
  });

  test("a delivery state this build has never heard of reads as unknown, with the row's other fields and a field it does not know left aside", async () => {
    const { daemon } = startFleetDaemon([
      { ok: true, result: { messageId: "m-1", state: "delivered", queuePosition: 3 } },
      { ok: true, result: { ...waiting, state: "cancelled", cancelledBy: "host" } },
    ]);
    const client = await connectTo(daemon);

    expect(await client.sendMessage({ seat: "builder-a", text: "hi" })).toEqual({
      ok: true,
      value: { messageId: "m-1", state: "unknown" },
    });
    const read = await client.deliveryStatus("m-2");
    expect(read.ok && read.value.state).toBe("unknown");
    expect(read.ok && read.value.attempts).toBe(1);
    expect(client.isOpen).toBe(true);

    client.close();
    daemon.stop();
  });

  test("a delivery state that is not a string is still a protocol failure of its own call, and the client goes on", async () => {
    const { daemon } = startFleetDaemon([
      { ok: true, result: { messageId: "m-1", state: 7 } },
      { ok: true, result: { alive: true } },
    ]);
    const client = await connectTo(daemon);

    expect(await client.sendMessage({ seat: "builder-a", text: "hi" })).toEqual({
      ok: false,
      error: { kind: "protocol", reason: "reply has no valid state" },
    });
    expect(client.isOpen).toBe(true);
    expect(await client.alive("builder-a")).toEqual({ ok: true, value: { isAlive: true } });

    client.close();
    daemon.stop();
  });
});

describe("a status", () => {
  test("a status is read with every section naming its source", async () => {
    const { daemon, seen } = startFleetDaemon([
      {
        ok: true,
        result: {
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
        },
      },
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
    expect(seen).toEqual([{ verb: "status", args: { seat: "builder-a" } }]);

    client.close();
    daemon.stop();
  });
});

describe("a status from a daemon newer than this build", () => {
  test("a source this build does not know reads as unknown, a field it does not know is left aside, and the client goes on", async () => {
    const { daemon } = startFleetDaemon([
      {
        ok: true,
        result: {
          seat: "builder-a",
          process: { pid: 1234, hasExited: false, exitCode: null, signal: null, cpuMillis: 9 },
          processSource: "supervisor",
          screen: { hash: "9f2c" },
          screenSource: "tmux",
          episode: null,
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
    expect(await client.alive("builder-a")).toEqual({ ok: true, value: { isAlive: true } });

    client.close();
    daemon.stop();
  });
});

describe("the daemon's refusals", () => {
  test("the daemon's refusals reach the caller with their code and reason", async () => {
    const { daemon } = startFleetDaemon([
      { ok: false, error: "SPAWN_FAILED", reason: "seat already spawned" },
      { ok: false, error: "BACKEND_DENIED", reason: "unknown message id" },
      {
        ok: false,
        error: "PRINCIPAL_DENIED",
        reason: "attach: principal is seat-scoped interactive — sendMessage is outside its verb set",
      },
      { ok: false, error: "UNKNOWN_SEAT", reason: "unknown seat builder-z" },
    ]);
    const client = await connectTo(daemon);

    expect(await client.start({ seat: "builder-a" })).toEqual({
      ok: false,
      error: { kind: "refused", error: "SPAWN_FAILED", reason: "seat already spawned" },
    });
    expect(await client.deliveryStatus("m-404")).toEqual({
      ok: false,
      error: { kind: "refused", error: "BACKEND_DENIED", reason: "unknown message id" },
    });
    expect(await client.sendMessage({ seat: "builder-a", text: "hi" })).toEqual({
      ok: false,
      error: {
        kind: "refused",
        error: "PRINCIPAL_DENIED",
        reason: "attach: principal is seat-scoped interactive — sendMessage is outside its verb set",
      },
    });
    expect(await client.status("builder-z")).toEqual({
      ok: false,
      error: { kind: "refused", error: "UNKNOWN_SEAT", reason: "unknown seat builder-z" },
    });

    client.close();
    daemon.stop();
  });

  test("a refusal whose code this build does not know reads as unknown, with its reason untouched, and the client goes on", async () => {
    const { daemon } = startFleetDaemon([
      { ok: false, error: "RATE_LIMITED", reason: "slow down", retryAfterMs: 500 },
      { ok: true, result: { alive: true } },
    ]);
    const client = await connectTo(daemon);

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
