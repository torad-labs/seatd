import { describe, expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { connectTo, startFakeDaemon, startFleetDaemon, TOKEN } from "./_fake-daemon.ts";

/** The fleet verbs that keep a seat's declaration and start seats from it, against a daemon that speaks protocol 1 by hand. */

const spawned: { seat: string; pid: number; token: string } = { seat: "builder-a", pid: 4242, token: TOKEN };
/** What the daemon always sends for a start, a resume or a restart: spawn's shape, the wake and the warnings. */
const started: JsonObject = {
  ...spawned,
  wakeSent: true,
  warnings: [],
};

/** What the lifecycle calls send, in the order the test makes them. */
const LIFECYCLE_FRAMES: JsonObject[] = [
  {
    verb: "declare",
    args: {
      seat: "builder-a",
      provider: "claude",
      workDir: "/srv/work",
      model: "opus",
      effort: "high",
      extraArgs: ["--a"],
    },
  },
  { verb: "undeclare", args: { seat: "builder-a" } },
  {
    verb: "start",
    args: { seat: "builder-a", provider: "codex", workDir: "/srv/work", resumeSessionId: "sess-1" },
  },
  { verb: "stop", args: { seat: "builder-a" } },
  { verb: "resume", args: { seat: "builder-a", sessionId: "sess-2" } },
  { verb: "restart", args: { seat: "builder-a" } },
  { verb: "recover" },
];

describe("the fleet capabilities", () => {
  test("both names of legacy capabilities work, but a create-only declare is never sent", async () => {
    const { daemon, seen } = startFleetDaemon([]);
    const client = await connectTo(daemon);

    expect(client.hasCapability("fleet-lifecycle")).toBe(true);
    expect(client.hasCapability("fleet-messaging")).toBe(true);
    expect(client.hasCapability("fleet-status")).toBe(true);
    // This hello is a daemon's from before 10e: the seatd names answer for the fleet-* ones it sent.
    expect(client.hasCapability("seat-lifecycle")).toBe(true);
    expect(client.hasCapability("seat-messaging")).toBe(true);
    expect(client.hasCapability("seat-status")).toBe(true);
    // The older daemon's claim-window-close is read as it was sent, and fails none of the hello's reading.
    expect(client.hasCapability("claim-window-close")).toBe(true);

    expect(
      await client.declare({
        seat: "builder-a",
        provider: "claude",
        workDir: "/srv/work",
        ifAbsent: true,
      }),
    ).toEqual({
      ok: false,
      error: {
        kind: "refused",
        error: "MALFORMED",
        reason:
          "the daemon does not list declare-if-absent, so it would ignore ifAbsent and update an existing declaration",
      },
    });
    expect(seen).toEqual([]);

    client.close();
    daemon.stop();
  });
});

describe("a create-only declaration capability", () => {
  test("a create-only declare sends ifAbsent to a daemon that advertises it", async () => {
    const seen: JsonObject[] = [];
    const daemon = startFakeDaemon((frame, send) => {
      if (typeof frame.token === "string") {
        send({
          ok: true,
          result: {
            authenticated: true,
            protocolVersion: 1,
            capabilities: ["fleet-lifecycle", "declare-if-absent"],
            writeEnc: ["latin1", "base64"],
          },
        });
        return;
      }
      seen.push(frame);
      send({ ok: true, result: { seat: "builder-a", updated: false } });
    });
    const client = await connectTo(daemon);

    expect(
      await client.declare({
        seat: "builder-a",
        provider: "claude",
        workDir: "/srv/work",
        ifAbsent: true,
      }),
    ).toEqual({ ok: true, value: { seat: "builder-a", isUpdated: false } });
    expect(seen).toEqual([
      {
        verb: "declare",
        args: { seat: "builder-a", provider: "claude", workDir: "/srv/work", ifAbsent: true },
      },
    ]);

    client.close();
    daemon.stop();
  });
});

describe("the lifecycle verbs", () => {
  test("each lifecycle call sends its verb with the protocol's own spelling and reads its reply", async () => {
    const { daemon, seen } = startFleetDaemon([
      { ok: true, result: { seat: "builder-a", updated: false } },
      { ok: true, result: { seat: "builder-a", removed: true } },
      { ok: true, result: { ...spawned, wakeSent: true, warnings: ["w"], probeId: "p-1" } },
      { ok: true, result: { killed: true } },
      { ok: true, result: { ...spawned, wakeSent: false, warnings: [] } },
      { ok: true, result: started },
      { ok: true, result: { recovered: [{ seat: "builder-a", pid: 7, wakeSent: true }], failed: [] } },
    ]);
    const client = await connectTo(daemon);

    expect(
      await client.declare({
        seat: "builder-a",
        provider: "claude",
        workDir: "/srv/work",
        model: "opus",
        effort: "high",
        extraArgs: ["--a"],
      }),
    ).toEqual({ ok: true, value: { seat: "builder-a", isUpdated: false } });
    expect(await client.undeclare("builder-a")).toEqual({
      ok: true,
      value: { seat: "builder-a", isRemoved: true },
    });
    expect(
      await client.start({
        seat: "builder-a",
        provider: "codex",
        workDir: "/srv/work",
        resumeSessionId: "sess-1",
      }),
    ).toEqual({
      ok: true,
      value: { ...spawned, extensionFields: [["probeId", "p-1"]], isWakeSent: true, warnings: ["w"] },
    });
    expect(await client.stop("builder-a")).toEqual({ ok: true, value: { isKilled: true } });
    expect(await client.resume("builder-a", "sess-2")).toEqual({
      ok: true,
      value: { ...spawned, extensionFields: [], isWakeSent: false, warnings: [] },
    });
    expect(await client.restart("builder-a")).toEqual({
      ok: true,
      value: { ...spawned, extensionFields: [], isWakeSent: true, warnings: [] },
    });
    expect(await client.recover()).toEqual({
      ok: true,
      value: { recovered: [{ seat: "builder-a", pid: 7, isWakeSent: true }], failed: [] },
    });

    expect(seen).toEqual(LIFECYCLE_FRAMES);

    client.close();
    daemon.stop();
  });
});

describe("what a declare or a start sends", () => {
  test("a declaration omits unset endpoint and session fields, while a start sends an explicit empty argument list", async () => {
    const { daemon, seen } = startFleetDaemon([
      { ok: true, result: { seat: "local-a", updated: false } },
      { ok: true, result: { seat: "builder-a", updated: true } },
      { ok: true, result: started },
    ]);
    const client = await connectTo(daemon);

    await client.declare({
      seat: "local-a",
      provider: "local",
      workDir: "/srv/work",
      harnessSessionId: "sess-9",
      endpoint: "http://127.0.0.1:8080/v1",
    });
    expect(await client.declare({ seat: "builder-a", provider: "claude", workDir: "/srv/work" })).toEqual({
      ok: true,
      value: { seat: "builder-a", isUpdated: true },
    });
    expect((await client.start({ seat: "builder-a", extraArgs: [] })).ok).toBe(true);

    expect(seen).toEqual([
      {
        verb: "declare",
        args: {
          seat: "local-a",
          provider: "local",
          workDir: "/srv/work",
          harnessSessionId: "sess-9",
          endpoint: "http://127.0.0.1:8080/v1",
        },
      },
      { verb: "declare", args: { seat: "builder-a", provider: "claude", workDir: "/srv/work" } },
      { verb: "start", args: { seat: "builder-a", extraArgs: [] } },
    ]);
    client.close();
    daemon.stop();
  });
});
