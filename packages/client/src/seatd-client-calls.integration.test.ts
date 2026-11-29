import { describe, expect, test } from "bun:test";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { readResizeResult } from "@seatd/protocol/verb-results-seat-input";
import { connectTo, type FakeDaemon, startFakeDaemon, withHello } from "./_fake-daemon.ts";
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
    send({ ok: true, result: { killed: false } });
  });
  return { daemon, seen };
}

describe("a kill", () => {
  test("a reply is read into the shape its own verb produces", async () => {
    const daemon = startFakeDaemon(
      withHello((frame, send) => {
        expect(frame).toEqual({ verb: "kill", args: { seat: "builder-a" } });
        send({ ok: true, result: { killed: true } });
      }),
    );
    const client = await connectTo(daemon);

    expect(await client.kill("builder-a")).toEqual({ ok: true, value: { isKilled: true } });

    client.close();
    daemon.stop();
  });

  test("a kill carries the episode label when the daemon lists kill-episode-label, and no label key when none is given", async () => {
    const { daemon, seen } = startKillDaemon(["write-enc", "kill-episode-label"]);
    const client = await connectTo(daemon);

    expect(client.hasCapability("kill-episode-label")).toBe(true);
    expect(await client.kill("builder-a", "ep-41")).toEqual({ ok: true, value: { isKilled: false } });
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
    expect(await client.kill("builder-a")).toEqual({ ok: true, value: { isKilled: false } });
    expect(seen).toEqual([{ verb: "kill", args: { seat: "builder-a" } }]);

    client.close();
    daemon.stop();
  });
});

describe("replies", () => {
  test("replies are claimed in request order, because a request carries no id", async () => {
    const answers: readonly JsonValue[] = [{ alive: true }, { alive: false }, { alive: true }];
    let answered = 0;
    const daemon = startFakeDaemon(
      withHello((_frame, send) => {
        send({ ok: true, result: answers[answered] ?? {} });
        answered += 1;
      }),
    );
    const client = await connectTo(daemon);

    const first = client.alive("a");
    const second = client.alive("b");
    const third = client.alive("c");

    expect(await first).toEqual({ ok: true, value: { isAlive: true } });
    expect(await second).toEqual({ ok: true, value: { isAlive: false } });
    expect(await third).toEqual({ ok: true, value: { isAlive: true } });

    client.close();
    daemon.stop();
  });

  test("a daemon refusal is an outcome the caller reads", async () => {
    const daemon = startFakeDaemon(
      withHello((_frame, send) => {
        send({ ok: false, error: "UNKNOWN_SEAT", reason: "unknown seat builder-a" });
      }),
    );
    const client = await connectTo(daemon);

    expect(await client.write({ seat: "builder-a", bytes: "ls\r" })).toEqual({
      ok: false,
      error: { kind: "refused", error: "UNKNOWN_SEAT", reason: "unknown seat builder-a" },
    });

    client.close();
    daemon.stop();
  });

  test("a reply this build cannot read is a protocol failure", async () => {
    const daemon = startFakeDaemon(
      withHello((_frame, send) => {
        send({ ok: true, result: { seat: "builder-a" } });
      }),
    );
    const client = await connectTo(daemon);

    expect(await client.spawn({ seat: "builder-a", provider: "claude" })).toEqual({
      ok: false,
      error: { kind: "protocol", reason: "reply has no pid" },
    });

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
describe("requests", () => {
  test("the arguments a call sends carry the protocol's own spelling", async () => {
    const seen: JsonObject[] = [];
    const daemon = startFakeDaemon(
      withHello((frame, send) => {
        seen.push(frame);
        send({ ok: true, result: {} });
      }),
    );
    const client = await connectTo(daemon);

    await client.write({ seat: "builder-a", bytes: "AP8=", encoding: "base64" });
    await client.resize({ seat: "builder-a", cols: 80, rows: 24, isViewport: true });
    await client.spawn({ seat: "grader-7", provider: "claude", labels: { run: "nightly-12", arm: "b" } });

    expect(seen).toEqual([
      { verb: "write", args: { seat: "builder-a", bytes: "AP8=", enc: "base64" } },
      { verb: "resize", args: { seat: "builder-a", cols: 80, rows: 24, viewport: true } },
      {
        verb: "spawn",
        args: { seat: "grader-7", provider: "claude", labels: { run: "nightly-12", arm: "b" } },
      },
    ]);

    client.close();
    daemon.stop();
  });

  test("a verb that takes nothing sends no args at all", async () => {
    const seen: JsonObject[] = [];
    const daemon = startFakeDaemon(
      withHello((frame, send) => {
        seen.push(frame);
        send({ ok: true, result: { seats: [] } });
      }),
    );
    const client = await connectTo(daemon);

    expect(await client.list()).toEqual({ ok: true, value: { seats: [] } });
    expect(seen).toEqual([{ verb: "list" }]);

    client.close();
    daemon.stop();
  });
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
