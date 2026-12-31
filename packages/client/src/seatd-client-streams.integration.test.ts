import { describe, expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { SUBSCRIBE_FILTER_CAPABILITY } from "@seatd/protocol/verbs-streams";
import { connectTo, helloWith, startFakeDaemon, startRecordingDaemon, withHello } from "./_fake-daemon.ts";

/** The event stream a subscribe or an attach opens, against a daemon that speaks protocol 1 by hand. */

/** What a test waits with reads paused, to show that nothing arrives. */
const PAUSED_QUIET_MS = 50;

test("attach input modes are opt-in and remain compatible with an older daemon's acknowledgement", async () => {
  const seen: JsonObject[] = [];
  const daemon = startFakeDaemon(
    withHello((frame, send) => {
      seen.push(frame);
      send({ ok: true, result: { attached: true, seat: "builder-a" } });
    }),
  );
  const client = await connectTo(daemon);
  const viewport = { cols: 80, rows: 24 };
  try {
    expect((await client.attach({ seat: "builder-a" })).ok).toBe(true);
    expect((await client.attach({ seat: "builder-a", shouldRestoreInputModes: false })).ok).toBe(true);
    expect((await client.attach({ seat: "builder-a", viewport, shouldRestoreInputModes: true })).ok).toBe(
      true,
    );
    expect(seen).toEqual([
      { verb: "attach", args: { seat: "builder-a" } },
      { verb: "attach", args: { seat: "builder-a", inputModes: false } },
      { verb: "attach", args: { seat: "builder-a", viewport, inputModes: true } },
    ]);
  } finally {
    client.close();
    daemon.stop();
  }
});

describe("a subscriber's events", () => {
  test("a subscriber receives ordered notifications and a pending read finishes on disconnect", async () => {
    const requests: JsonObject[] = [];
    const daemon = startFakeDaemon(
      withHello((frame, send) => {
        requests.push(frame);
        send({ ok: true, result: { subscribed: true, seat: "builder-a" } });
      }),
    );
    const client = await connectTo(daemon);

    expect(await client.subscribe("builder-a")).toEqual({
      ok: true,
      value: { isSubscribed: true, seat: "builder-a" },
    });

    expect((await client.subscribe("builder-a", { isExitDetailed: true })).ok).toBe(true);
    expect(requests).toEqual([
      { verb: "subscribe", args: { seat: "builder-a" } },
      { verb: "subscribe", args: { seat: "builder-a", exitDetail: true } },
    ]);
    daemon.send({ type: "event", event: "output", seat: "builder-a" });
    daemon.send({ type: "event", event: "screen-hash-change", seat: "builder-a" });
    daemon.send({ type: "event", event: "exit", seat: "builder-a" });

    const events = client.events();
    expect((await events.next()).value).toEqual({ kind: "output", seat: "builder-a" });
    expect((await events.next()).value).toEqual({ kind: "screen-hash-change", seat: "builder-a" });
    expect((await events.next()).value).toEqual({ kind: "exit", seat: "builder-a" });
    const waiting = events.next();
    daemon.disconnect();
    expect(await waiting).toEqual({ done: true, value: undefined });
    expect(client.failure).toEqual({ kind: "transport", reason: "the daemon closed the connection" });

    daemon.stop();
  });
});

test("subscribe with events refuses older daemons and forwards the filter when subscribe-filter is advertised", async () => {
  const older = startRecordingDaemon([{ ok: true, result: { subscribed: true, seat: "builder-a" } }]);
  const legacyClient = await connectTo(older.daemon);
  try {
    const denied = await legacyClient.subscribe("builder-a", { events: ["exited", "idle"] });
    expect(denied).toEqual({
      ok: false,
      error: {
        kind: "refused",
        error: "BACKEND_DENIED",
        reason: `daemon does not offer ${SUBSCRIBE_FILTER_CAPABILITY}`,
      },
    });
    expect(older.seen).toEqual([]);
  } finally {
    legacyClient.close();
    older.daemon.stop();
  }

  const capable = startRecordingDaemon(
    [{ ok: true, result: { subscribed: true, seat: "builder-a", events: ["exited", "idle"] } }],
    helloWith("attach-event-diverged", "attach-stream", SUBSCRIBE_FILTER_CAPABILITY),
  );
  const filteredClient = await connectTo(capable.daemon);
  try {
    const accepted = await filteredClient.subscribe("builder-a", { events: ["exited", "idle"] });
    expect(accepted).toEqual({
      ok: true,
      value: { isSubscribed: true, seat: "builder-a", events: ["exited", "idle"] },
    });
    expect(capable.seen).toEqual([
      { verb: "subscribe", args: { seat: "builder-a", events: ["exited", "idle"] } },
    ]);
  } finally {
    filteredClient.close();
    capable.daemon.stop();
  }
});

describe("an attach observer", () => {
  test("an attach interleaves replies and preserves output order across paused reads and close", async () => {
    const daemon = startFakeDaemon(
      withHello((frame, send) => {
        if (frame.verb === "attach") {
          send({ ok: true, result: { attached: true, seat: "builder-a", writeEnc: ["latin1", "base64"] } });
          send({ type: "event", event: "output", seat: "builder-a", data: "ready\r\n" });
          return;
        }
        send({ type: "event", event: "output", seat: "builder-a", data: "tick" });
        send({ ok: true, result: { alive: true } });
      }),
    );
    const client = await connectTo(daemon);

    try {
      expect(await client.attach({ seat: "builder-a" })).toEqual({
        ok: true,
        value: { isAttached: true, seat: "builder-a", writeEncodings: ["latin1", "base64"] },
      });
      expect(await client.alive("builder-a")).toEqual({ ok: true, value: { isAlive: true } });

      const events = client.events();
      expect((await events.next()).value).toEqual({
        kind: "output",
        seat: "builder-a",
        chunk: "ready\r\n",
      });
      expect((await events.next()).value).toEqual({ kind: "output", seat: "builder-a", chunk: "tick" });

      client.pauseReads();
      daemon.send({ type: "event", event: "output", seat: "builder-a", data: "first" });
      daemon.send({ type: "event", event: "output", seat: "builder-a", data: "second" });

      const next = events.next();
      const stillWaiting = Symbol("still waiting");
      expect(await Promise.race([next, Bun.sleep(PAUSED_QUIET_MS).then(() => stillWaiting)])).toBe(
        stillWaiting,
      );

      client.resumeReads();
      expect((await next).value).toEqual({ kind: "output", seat: "builder-a", chunk: "first" });
      expect((await events.next()).value).toEqual({ kind: "output", seat: "builder-a", chunk: "second" });
      client.close();
      client.pauseReads();
      client.resumeReads();
      expect(client.isOpen).toBe(false);
      expect((await events.next()).done).toBe(true);
    } finally {
      client.close();
      daemon.stop();
    }
  });
});

describe("a viewport attach", () => {
  test("a viewport attach learns the canonical grid it looks through", async () => {
    const seen: JsonObject[] = [];
    const daemon = startFakeDaemon(
      withHello((frame, send) => {
        seen.push(frame);
        send({
          ok: true,
          result: {
            attached: true,
            seat: "builder-a",
            writeEnc: ["latin1", "base64"],
            viewport: { cols: 80, rows: 24, canonicalCols: 120, canonicalRows: 40 },
          },
        });
      }),
    );
    const client = await connectTo(daemon);

    expect(await client.attach({ seat: "builder-a", viewport: { cols: 80, rows: 24 } })).toEqual({
      ok: true,
      value: {
        isAttached: true,
        seat: "builder-a",
        writeEncodings: ["latin1", "base64"],
        viewport: { cols: 80, rows: 24, canonicalCols: 120, canonicalRows: 40 },
      },
    });
    expect(seen).toEqual([{ verb: "attach", args: { seat: "builder-a", viewport: { cols: 80, rows: 24 } } }]);

    daemon.send({ type: "event", event: "diverged", seat: "builder-a" });
    expect((await client.events().next()).value).toEqual({ kind: "diverged", seat: "builder-a" });

    client.close();
    daemon.stop();
  });
});
