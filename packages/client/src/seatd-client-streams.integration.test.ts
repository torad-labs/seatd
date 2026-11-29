import { describe, expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { readAttachAck } from "@seatd/protocol/verb-results-streams";
import { connectTo, startFakeDaemon, withHello } from "./_fake-daemon.ts";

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
    expect((await client.attach({ seat: "builder-a", shouldRestoreInputModes: true })).ok).toBe(true);
    expect((await client.attach({ seat: "builder-a", viewport })).ok).toBe(true);
    expect((await client.attach({ seat: "builder-a", viewport, shouldRestoreInputModes: true })).ok).toBe(
      true,
    );
    expect(seen).toEqual([
      { verb: "attach", args: { seat: "builder-a" } },
      { verb: "attach", args: { seat: "builder-a", inputModes: false } },
      { verb: "attach", args: { seat: "builder-a", inputModes: true } },
      { verb: "attach", args: { seat: "builder-a", viewport } },
      { verb: "attach", args: { seat: "builder-a", viewport, inputModes: true } },
    ]);
  } finally {
    client.close();
    daemon.stop();
  }
});

test("generic watch calls preserve their arguments and opt in only when requested", async () => {
  const seen: JsonObject[] = [];
  const daemon = startFakeDaemon(
    withHello((frame, send) => {
      seen.push(frame);
      send({ ok: true, result: { attached: true, seat: "builder-a" } });
    }),
  );
  const client = await connectTo(daemon);
  const viewport = { cols: 120, rows: 40 };
  try {
    expect(
      (await client.call("watch", { args: { seat: "builder-a", viewport }, read: readAttachAck })).ok,
    ).toBe(true);
    expect(
      (
        await client.call("watch", {
          args: { seat: "builder-a", viewport, inputModes: true },
          read: readAttachAck,
        })
      ).ok,
    ).toBe(true);
    expect(seen).toEqual([
      { verb: "watch", args: { seat: "builder-a", viewport } },
      { verb: "watch", args: { seat: "builder-a", viewport, inputModes: true } },
    ]);
  } finally {
    client.close();
    daemon.stop();
  }
});

describe("a subscriber's events", () => {
  test("a subscriber's notifications reach the event stream", async () => {
    const daemon = startFakeDaemon(
      withHello((_frame, send) => {
        send({ ok: true, result: { subscribed: true, seat: "builder-a" } });
      }),
    );
    const client = await connectTo(daemon);

    expect(await client.subscribe("builder-a")).toEqual({
      ok: true,
      value: { isSubscribed: true, seat: "builder-a" },
    });

    daemon.send({ type: "event", event: "output", seat: "builder-a" });
    daemon.send({ type: "event", event: "screen-hash-change", seat: "builder-a" });
    daemon.send({ type: "event", event: "exit", seat: "builder-a" });

    const events = client.events();
    expect((await events.next()).value).toEqual({ kind: "output", seat: "builder-a" });
    expect((await events.next()).value).toEqual({ kind: "screen-hash-change", seat: "builder-a" });
    expect((await events.next()).value).toEqual({ kind: "exit", seat: "builder-a" });

    client.close();
    daemon.stop();
  });

  test("divergence reaches the stream, so a viewport client knows to repaint", async () => {
    const daemon = startFakeDaemon(withHello(() => undefined));
    const client = await connectTo(daemon);

    daemon.send({ type: "event", event: "diverged", seat: "builder-a" });
    const events = client.events();
    expect((await events.next()).value).toEqual({ kind: "diverged", seat: "builder-a" });

    client.close();
    daemon.stop();
  });

  test("the event stream ends when the connection does", async () => {
    const daemon = startFakeDaemon(withHello(() => undefined));
    const client = await connectTo(daemon);

    const events = client.events();
    const waiting = events.next();
    daemon.disconnect();
    expect(await waiting).toEqual({ done: true, value: undefined });

    daemon.stop();
  });
});

describe("a detailed subscribe", () => {
  test("a detailed subscribe sends exitDetail, and its exit event carries the end, the pid and the labels", async () => {
    const asked: unknown[] = [];
    const daemon = startFakeDaemon(
      withHello((frame, send) => {
        asked.push(frame.args);
        send({ ok: true, result: { subscribed: true, seat: "grader-7" } });
        send({
          type: "event",
          event: "exit",
          seat: "grader-7",
          end: "natural",
          pid: 41_522,
          labels: { episodeLabel: "ep-41" },
        });
      }),
    );
    const client = await connectTo(daemon);

    expect(await client.subscribe("grader-7", { isExitDetailed: true })).toEqual({
      ok: true,
      value: { isSubscribed: true, seat: "grader-7" },
    });
    expect((await client.events().next()).value).toEqual({
      kind: "exit",
      seat: "grader-7",
      end: "natural",
      pid: 41_522,
      labels: { episodeLabel: "ep-41" },
    });
    expect(await client.subscribe("grader-7")).toMatchObject({ ok: true });
    expect(asked).toEqual([{ seat: "grader-7", exitDetail: true }, { seat: "grader-7" }]);

    client.close();
    daemon.stop();
  });
});

describe("an attach observer", () => {
  test("an attach observer's output carries the bytes, and a reply still interleaves", async () => {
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

    client.close();
    daemon.stop();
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

    client.close();
    daemon.stop();
  });
});

describe("pausing reads", () => {
  test("while reads are paused what the daemon sends waits, and once they resume it arrives in order", async () => {
    const daemon = startFakeDaemon(withHello(() => undefined));
    const client = await connectTo(daemon);
    try {
      client.pauseReads();
      daemon.send({ type: "event", event: "output", seat: "builder-a", data: "first" });
      daemon.send({ type: "event", event: "output", seat: "builder-a", data: "second" });

      const events = client.events();
      const next = events.next();
      const stillWaiting = Symbol("still waiting");
      expect(await Promise.race([next, Bun.sleep(PAUSED_QUIET_MS).then(() => stillWaiting)])).toBe(
        stillWaiting,
      );

      client.resumeReads();
      expect((await next).value).toEqual({ kind: "output", seat: "builder-a", chunk: "first" });
      expect((await events.next()).value).toEqual({ kind: "output", seat: "builder-a", chunk: "second" });
    } finally {
      client.close();
      daemon.stop();
    }
  });

  test("pausing and resuming a client whose connection has ended does nothing", async () => {
    const daemon = startFakeDaemon(withHello(() => undefined));
    const client = await connectTo(daemon);

    client.close();
    expect(() => client.pauseReads()).not.toThrow();
    expect(() => client.resumeReads()).not.toThrow();

    daemon.stop();
  });
});
