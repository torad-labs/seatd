import { describe, expect, test } from "bun:test";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { malformed, ok, type ParseResult } from "@seatd/protocol/protocol-result";
import { objectOf } from "@seatd/protocol/result-field-readers";
import { type FakeDaemon, HELLO, startFakeDaemon, TOKEN } from "./_fake-daemon.ts";
import { callWaiting } from "./seatd-client.ts";

/** A waiting verb through `callWaiting` (09-wire-protocol.md, Waiting verbs), against a daemon that speaks protocol 1 by hand. */

/** The deadline the calls here ask for. */
const DEADLINE_MS = 2000;

/** What the daemon sees of a waiting call: its connection's token, its one verb, and its connection closing. */
const ONE_CALL = ["token", 'verb "waitFor"', "closed"];

/** A test extension's reader: its `waitFor` verb answers whether the wait was met. */
function readMet(result: JsonValue): ParseResult<boolean> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const { met } = shape.value;
  if (typeof met === "boolean") {
    return ok(met);
  }
  return malformed("reply has no met");
}

/** What the fake daemon saw: each connection's token, each verb frame, and each connection closing. */
interface Seen {
  readonly events: string[];
  readonly verbs: JsonObject[];
}

/**
 * A daemon that answers each token with the hello and each verb with `answer`'s reply, or with nothing
 * when it gives none, as a wait still waiting does.
 */
function waitingDaemon(answer: (frame: JsonObject) => JsonValue | undefined): {
  readonly daemon: FakeDaemon;
  readonly seen: Seen;
} {
  const seen: Seen = { events: [], verbs: [] };
  const daemon = startFakeDaemon(
    (frame, send) => {
      if (typeof frame.token === "string") {
        seen.events.push("token");
        send(HELLO);
        return;
      }
      seen.events.push(`verb ${JSON.stringify(frame.verb)}`);
      seen.verbs.push(frame);
      const reply = answer(frame);
      if (reply !== undefined) {
        send(reply);
      }
    },
    {
      closed: () => {
        seen.events.push("closed");
      },
    },
  );
  return { daemon, seen };
}

function connectionTo(daemon: FakeDaemon): { readonly socketPath: string; readonly token: string } {
  return { socketPath: daemon.socketPath, token: TOKEN };
}

/** Resolves once the daemon has seen `count` events. */
async function seenAtLeast(seen: Seen, count: number): Promise<void> {
  while (seen.events.length < count) {
    await Bun.sleep(1);
  }
}

describe("a waiting call's connection (09-wire-protocol.md, Waiting verbs)", () => {
  test("is its own, carries the deadline, and closes once the call is answered", async () => {
    const { daemon, seen } = waitingDaemon(() => ({ ok: true, result: { met: true } }));
    const met = await callWaiting(connectionTo(daemon), {
      verb: "waitFor",
      args: { seat: "builder-a", timeoutMs: 1 },
      timeoutMs: DEADLINE_MS,
      read: readMet,
    });
    expect(met).toEqual({ ok: true, value: true });
    await seenAtLeast(seen, ONE_CALL.length);
    expect(seen.events).toEqual(ONE_CALL);
    expect(seen.verbs).toEqual([{ verb: "waitFor", args: { seat: "builder-a", timeoutMs: DEADLINE_MS } }]);
    daemon.stop();
  });

  test("closes on an abort, so the daemon stops waiting, and the call answers closed", async () => {
    const { daemon, seen } = waitingDaemon(() => undefined);
    const caller = new AbortController();
    const call = callWaiting(connectionTo(daemon), {
      verb: "waitFor",
      timeoutMs: DEADLINE_MS,
      read: readMet,
      signal: caller.signal,
    });
    await seenAtLeast(seen, ONE_CALL.indexOf("closed"));
    caller.abort();
    expect(await call).toEqual({ ok: false, error: { kind: "closed", reason: "the client was closed" } });
    await seenAtLeast(seen, ONE_CALL.length);
    expect(seen.events).toEqual(ONE_CALL);
    daemon.stop();
  });

  test("is never opened for a call aborted before it starts", async () => {
    const { daemon, seen } = waitingDaemon(() => undefined);
    const caller = new AbortController();
    caller.abort();
    expect(
      await callWaiting(connectionTo(daemon), {
        verb: "waitFor",
        timeoutMs: DEADLINE_MS,
        read: readMet,
        signal: caller.signal,
      }),
    ).toEqual({ ok: false, error: { kind: "closed", reason: "the waitFor wait was aborted" } });
    expect(seen.events).toEqual([]);
    daemon.stop();
  });
});

describe("a waiting call's answer", () => {
  test("is the daemon's refusal when it refuses", async () => {
    const refusal = {
      error: "BACKEND_DENIED",
      reason: "server is quiescing — waitFor stopped waiting",
    } as const;
    const { daemon } = waitingDaemon(() => ({ ok: false, ...refusal }));
    expect(
      await callWaiting(connectionTo(daemon), { verb: "waitFor", timeoutMs: DEADLINE_MS, read: readMet }),
    ).toEqual({ ok: false, error: { kind: "refused", ...refusal } });
    daemon.stop();
  });

  test("is a transport failure once the deadline, the daemon's grace and the slack pass with no reply", async () => {
    const { daemon } = waitingDaemon(() => undefined);
    const failed = await callWaiting(connectionTo(daemon), {
      verb: "waitFor",
      timeoutMs: 0,
      replySlackMs: 0,
      read: readMet,
    });
    expect(failed).toEqual({
      ok: false,
      error: { kind: "transport", reason: expect.stringContaining("the waitFor request") },
    });
    daemon.stop();
  });
});
