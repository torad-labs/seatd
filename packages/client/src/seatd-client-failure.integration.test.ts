import { describe, expect, test } from "bun:test";
import { bytesOfBrokenFrame, connectTo, startFakeDaemon, TOKEN, withHello } from "./_fake-daemon.ts";
import { describeFailure } from "./client-failure.ts";
import { createSeatdClient } from "./seatd-client.ts";

/** How the client ends, and what it says about why, against a daemon that speaks protocol 1 by hand. */

/** How long a test waits for the socket's own close to arrive after the client hung up on a bad frame. */
const CLOSE_SETTLE_MS = 20;

/** How long a test waits past the first call's reply time, which is when its deadline would have fired. */
const PAST_DEADLINE_MS = 450;

describe("why the connection ended", () => {
  test("nothing is named while the connection is open", async () => {
    const daemon = startFakeDaemon(withHello(() => undefined));
    const client = await connectTo(daemon);

    expect(client.failure).toBeUndefined();

    client.close();
    daemon.stop();
  });

  test("the daemon hanging up is named as the transport's own reason", async () => {
    const daemon = startFakeDaemon(withHello(() => undefined));
    const client = await connectTo(daemon);

    const events = client.events();
    const waiting = events.next();
    daemon.disconnect();
    await waiting;
    expect(client.failure).toEqual({ kind: "transport", reason: "the daemon closed the connection" });

    daemon.stop();
  });

  test("a malformed frame is named as the protocol fault, and the socket closing after it does not replace it", async () => {
    const daemon = startFakeDaemon(withHello(() => undefined));
    const client = await connectTo(daemon);

    const events = client.events();
    const waiting = events.next();
    daemon.sendBytes(bytesOfBrokenFrame());
    await waiting;
    // The client hangs up on a malformed frame, and the socket then reports a close of its own.
    await Bun.sleep(CLOSE_SETTLE_MS);
    expect(client.failure).toEqual({ kind: "protocol", reason: "seatd sent a malformed frame" });

    daemon.stop();
  });

  test("closing the client is named as a close", async () => {
    const daemon = startFakeDaemon(withHello(() => undefined));
    const client = await connectTo(daemon);

    client.close();
    expect(client.failure).toEqual({ kind: "closed", reason: "the client was closed" });

    daemon.stop();
  });
});

describe("a frame the client cannot take", () => {
  test("a malformed frame ends the client and fails what was in flight", async () => {
    const daemon = startFakeDaemon(
      withHello((_frame, _send) => {
        daemon.sendBytes(bytesOfBrokenFrame());
      }),
    );
    const client = await connectTo(daemon);

    expect(await client.alive("builder-a")).toEqual({
      ok: false,
      error: { kind: "protocol", reason: "seatd sent a malformed frame" },
    });
    expect(client.isOpen).toBe(false);

    daemon.stop();
  });

  test("a reply nobody asked for ends the client", async () => {
    const daemon = startFakeDaemon(withHello(() => undefined));
    const client = await connectTo(daemon);

    daemon.send({ ok: true, result: {} });
    const events = client.events();
    expect(await events.next()).toEqual({ done: true, value: undefined });
    expect(client.isOpen).toBe(false);

    daemon.stop();
  });
});

describe("the daemon hanging up", () => {
  test("the daemon hanging up mid-call fails that call", async () => {
    const daemon = startFakeDaemon(
      withHello(() => {
        daemon.disconnect();
      }),
    );
    const client = await connectTo(daemon);

    const outcome = await client.alive("builder-a");
    expect(outcome.ok).toBe(false);
    if (outcome.ok) {
      throw new Error("a call cannot succeed after the daemon hangs up");
    }
    expect(outcome.error.kind).toBe("transport");

    daemon.stop();
  });

  test("a closed client refuses further calls", async () => {
    const daemon = startFakeDaemon(withHello(() => undefined));
    const client = await connectTo(daemon);

    client.close();
    expect(client.isOpen).toBe(false);
    expect(await client.alive("builder-a")).toEqual({
      ok: false,
      error: { kind: "closed", reason: "the client was closed" },
    });

    daemon.stop();
  });
});

describe("a verb the daemon never answers", () => {
  test("a daemon that accepts the token and then stops answering a verb fails the call once the reply time runs out", async () => {
    const daemon = startFakeDaemon(withHello(() => undefined));
    const opened = await createSeatdClient({
      socketPath: daemon.socketPath,
      token: TOKEN,
      replyTimeoutMs: 50,
    });
    if (!opened.ok) {
      throw new Error(`the client did not connect: ${describeFailure(opened.error)}`);
    }
    const client = opened.value;

    const silent = {
      ok: false,
      error: { kind: "transport", reason: "seatd did not answer the alive request within 0.05 s" },
    } as const;
    const first = client.alive("builder-a");
    const queuedBehindIt = client.kill("builder-a");
    expect(await first).toEqual(silent);
    // Replies are claimed in request order, so the call behind a lost reply can never be told its own.
    expect(await queuedBehindIt).toEqual(silent);
    expect(client.isOpen).toBe(false);
    expect(await client.alive("builder-a")).toEqual(silent);

    daemon.stop();
  });
});

describe("an attach that goes silent", () => {
  test("an attach that goes silent is bounded too, because events arriving are not a reply", async () => {
    const daemon = startFakeDaemon(
      withHello((frame, send) => {
        if (frame.verb === "attach") {
          send({ ok: true, result: { attached: true, seat: "builder-a", writeEnc: ["latin1"] } });
        }
      }),
    );
    const opened = await createSeatdClient({
      socketPath: daemon.socketPath,
      token: TOKEN,
      replyTimeoutMs: 80,
    });
    if (!opened.ok) {
      throw new Error(`the client did not connect: ${describeFailure(opened.error)}`);
    }
    const client = opened.value;
    expect((await client.attach({ seat: "builder-a" })).ok).toBe(true);

    const typing = client.write({ seat: "builder-a", bytes: "ls" });
    const ticks = setInterval(() => {
      daemon.send({ type: "event", event: "output", seat: "builder-a", data: "tick" });
    }, 10);
    const outcome = await typing;
    clearInterval(ticks);

    expect(outcome).toEqual({
      ok: false,
      error: { kind: "transport", reason: "seatd did not answer the write request within 0.08 s" },
    });

    daemon.stop();
  });
});

describe("a reply inside the time", () => {
  test("a reply inside the time is not cut off, and the time does not run on after it", async () => {
    const daemon = startFakeDaemon(
      withHello((_frame, send) => {
        setTimeout(() => {
          send({ ok: true, result: { alive: true } });
        }, 10);
      }),
    );
    const opened = await createSeatdClient({
      socketPath: daemon.socketPath,
      token: TOKEN,
      replyTimeoutMs: 300,
    });
    if (!opened.ok) {
      throw new Error(`the client did not connect: ${describeFailure(opened.error)}`);
    }
    const client = opened.value;

    expect(await client.alive("builder-a")).toEqual({ ok: true, value: { isAlive: true } });
    // The first call's deadline would have passed by now. The client is still usable, so it was cleared.
    await Bun.sleep(PAST_DEADLINE_MS);
    expect(client.isOpen).toBe(true);
    expect(await client.alive("builder-a")).toEqual({ ok: true, value: { isAlive: true } });

    client.close();
    daemon.stop();
  });
});
