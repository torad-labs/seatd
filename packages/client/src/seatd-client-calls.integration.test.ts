import { describe, expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { WITHDRAW_MESSAGE_CAPABILITY } from "@seatd/protocol/message-withdrawal";
import { readResizeResult } from "@seatd/protocol/verb-results-seat-input";
import {
  connectTo,
  type FakeDaemon,
  HELLO,
  startFakeDaemon,
  startRecordingDaemon,
  withHello,
} from "./_fake-daemon.ts";
import { describeFailure } from "./client-failure.ts";

/** What the client's calls send and how they read the answers, against a daemon that speaks protocol 1 by hand. */

/** A text of 300 KiB, more than one frame holds. */
const OVERSIZED_REQUEST_BYTES = 307_200;
const VIEWPORT_GENERATION = 7;

/** The refusal the client gives a request over a frame: the daemon's own code, the client's own text. */
const TOO_LARGE_REFUSAL =
  /^MALFORMED: request too large: it takes 3\d{5} bytes, at most 262144 fit in one frame$/u;

/** A daemon that answers the token with a hello listing `capabilities`, and records every verb frame after it. */
function startKillDaemon(capabilities: readonly string[]): {
  readonly daemon: FakeDaemon;
  readonly seen: JsonObject[];
} {
  const seen: JsonObject[] = [];
  const daemon = startFakeDaemon((frame, send) => {
    if (typeof frame.token === "string") {
      send({
        ok: true,
        result: { authenticated: true, protocolVersion: 1, capabilities, writeEnc: ["latin1", "base64"] },
      });
      return;
    }
    seen.push(frame);
    send({ ok: true, result: { killed: seen.length === 1 } });
  });
  return { daemon, seen };
}

describe("a kill", () => {
  test("a kill carries the episode label when the daemon lists kill-episode-label, and no label key when none is given", async () => {
    const { daemon, seen } = startKillDaemon(["write-enc", "kill-episode-label"]);
    const client = await connectTo(daemon);

    expect(client.hasCapability("kill-episode-label")).toBe(true);
    expect(await client.kill("builder-a", "ep-41")).toEqual({ ok: true, value: { isKilled: true } });
    expect(await client.kill("builder-a")).toEqual({ ok: true, value: { isKilled: false } });
    expect(seen).toEqual([
      { verb: "kill", args: { seat: "builder-a", episodeLabel: "ep-41" } },
      { verb: "kill", args: { seat: "builder-a" } },
    ]);

    client.close();
    daemon.stop();
  });

  test("a kill naming a label is never sent to a daemon that does not list kill-episode-label, which would drop the label and kill the seat", async () => {
    const { daemon, seen } = startKillDaemon(["write-enc", "seat-status"]);
    const client = await connectTo(daemon);

    expect(client.hasCapability("kill-episode-label")).toBe(false);
    const refused = await client.kill("builder-a", "ep-41");
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.error.kind === "refused" && refused.error.error).toBe("MALFORMED");
    expect(seen).toEqual([]);
    // The plain kill is the same call as ever, and the connection is still good for it.
    expect(await client.kill("builder-a")).toEqual({ ok: true, value: { isKilled: true } });
    expect(seen).toEqual([{ verb: "kill", args: { seat: "builder-a" } }]);

    client.close();
    daemon.stop();
  });
});

describe("replies", () => {
  test("an in-flight refusal belongs only to its caller and leaves later replies in FIFO order", async () => {
    const { daemon, seen } = startRecordingDaemon([
      { ok: true, result: { alive: true } },
      { ok: false, error: "UNKNOWN_SEAT", reason: "unknown seat builder-a" },
      { ok: true, result: { alive: false } },
      { ok: true, result: { alive: true } },
    ]);
    const client = await connectTo(daemon);
    try {
      const first = client.alive("a");
      const write = client.write({ seat: "builder-a", bytes: "AP8=", encoding: "base64" });
      const second = client.alive("b");
      const third = client.alive("c");
      expect(await first).toEqual({ ok: true, value: { isAlive: true } });
      expect(await write).toEqual({
        ok: false,
        error: { kind: "refused", error: "UNKNOWN_SEAT", reason: "unknown seat builder-a" },
      });
      expect(await second).toEqual({ ok: true, value: { isAlive: false } });
      expect(await third).toEqual({ ok: true, value: { isAlive: true } });
      expect(seen).toEqual([
        { verb: "alive", args: { seat: "a" } },
        { verb: "write", args: { seat: "builder-a", bytes: "AP8=", enc: "base64" } },
        { verb: "alive", args: { seat: "b" } },
        { verb: "alive", args: { seat: "c" } },
      ]);
    } finally {
      client.close();
      daemon.stop();
    }
  });

  test("a spawn reply without a seat is refused even when the request named one", async () => {
    const { daemon, seen } = startRecordingDaemon([{ ok: true, result: { pid: 4242, token: "token" } }]);
    const client = await connectTo(daemon);

    expect(
      await client.spawn({ seat: "grader-7", provider: "claude", labels: { run: "nightly-12", arm: "b" } }),
    ).toEqual({ ok: false, error: { kind: "protocol", reason: "reply has no seat" } });
    expect(seen).toEqual([
      {
        verb: "spawn",
        args: { seat: "grader-7", provider: "claude", labels: { run: "nightly-12", arm: "b" } },
      },
    ]);

    client.close();
    daemon.stop();
  });
});

test("a generic observer resize tags only events after its accepted reply without sending the local generation", async () => {
  const seen: JsonObject[] = [];
  const daemon = startFakeDaemon(
    withHello((frame, send) => {
      seen.push(frame);
      send({ type: "event", event: "output", seat: "builder-a", data: "before" });
      send({ ok: true, result: { viewport: true, cols: 120, rows: 40 } });
      send({ type: "event", event: "output", seat: "builder-a", data: "after" });
    }),
  );
  const client = await connectTo(daemon);
  try {
    expect(
      await client.call("watchResize", {
        args: { seat: "builder-a", cols: 120, rows: 40, viewport: true },
        read: readResizeResult,
        localViewportGeneration: VIEWPORT_GENERATION,
      }),
    ).toEqual({ ok: true, value: { isViewport: true, cols: 120, rows: 40 } });
    const events = client.events();
    expect((await events.next()).value).toEqual({ kind: "output", seat: "builder-a", chunk: "before" });
    expect((await events.next()).value).toEqual({
      kind: "output",
      seat: "builder-a",
      chunk: "after",
      localViewport: { generation: VIEWPORT_GENERATION, cols: 120, rows: 40 },
    });
    expect(seen).toEqual([
      { verb: "watchResize", args: { seat: "builder-a", cols: 120, rows: 40, viewport: true } },
    ]);
  } finally {
    client.close();
    daemon.stop();
  }
});
describe("a request too large for a frame", () => {
  test("a request too large for a frame is refused MALFORMED, never sent, and leaves the client usable", async () => {
    const seen: JsonObject[] = [];
    const daemon = startFakeDaemon(
      withHello((frame, send) => {
        seen.push(frame);
        send({ ok: true, result: { alive: true } });
      }),
    );
    const client = await connectTo(daemon);

    const outcome = await client.sendMessage({
      seat: "builder-a",
      text: "x".repeat(OVERSIZED_REQUEST_BYTES),
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) {
      throw new Error("a request over a frame cannot be accepted");
    }
    expect(outcome.error.kind).toBe("refused");
    expect(outcome.error).toMatchObject({ error: "MALFORMED" });
    expect(describeFailure(outcome.error)).toMatch(TOO_LARGE_REFUSAL);

    expect(await client.alive("builder-a")).toEqual({ ok: true, value: { isAlive: true } });
    expect(seen).toEqual([{ verb: "alive", args: { seat: "builder-a" } }]);

    client.close();
    daemon.stop();
  });
});

test("Stop, send and withdrawal bypass an unanswered submit on the same client", async () => {
  const submitted = Promise.withResolvers<void>();
  const daemon = startFakeDaemon((frame, send) => {
    if (typeof frame.token === "string") {
      send({
        ok: true,
        result: {
          authenticated: true,
          protocolVersion: 1,
          capabilities: ["attach-stream", "write-enc", "seat-messaging", WITHDRAW_MESSAGE_CAPABILITY],
          writeEnc: ["latin1", "base64"],
        },
      });
    } else if (frame.verb === "submit") {
      submitted.resolve();
    } else if (frame.verb === "stop") {
      send({ ok: true, result: { killed: true } });
    } else if (frame.verb === "sendMessage") {
      send({ ok: true, result: { messageId: "m-2", state: "queued" } });
    } else if (frame.verb === "withdrawMessage") {
      send({ ok: true, result: { messageId: "m-2" } });
    }
  });
  const client = await connectTo(daemon);
  try {
    const pending = client.submit({ seat: "desk", text: "first" });
    await submitted.promise;
    expect(await client.sendMessage({ seat: "desk", text: "second" })).toMatchObject({
      ok: true,
      value: { messageId: "m-2" },
    });
    expect(await client.withdrawMessage("m-2")).toEqual({ ok: true, value: { messageId: "m-2" } });
    expect(await client.stop("desk")).toEqual({ ok: true, value: { isKilled: true } });
    client.close();
    expect(await pending).toMatchObject({ ok: false, error: { kind: "closed" } });
  } finally {
    client.close();
    daemon.stop();
  }
});

test("a Stop during a slow launch handshake cancels the pending launch before dispatch", async () => {
  const connecting = Promise.withResolvers<void>();
  let greeted = false;
  const daemon = startFakeDaemon((frame, send) => {
    if (typeof frame.token === "string") {
      if (greeted) {
        connecting.resolve();
      } else {
        greeted = true;
        send(HELLO);
      }
    } else if (frame.verb === "stop") {
      send({ ok: true, result: { killed: true } });
    }
  });
  const client = await connectTo(daemon);
  try {
    const launch = client.spawn({ seat: "desk", provider: "claude" });
    await connecting.promise;
    expect(await client.stop("desk")).toEqual({ ok: true, value: { isKilled: true } });
    expect(await launch).toMatchObject({ ok: false, error: { kind: "closed" } });
    expect(client.isOpen).toBe(true);
  } finally {
    client.close();
    daemon.stop();
  }
});
