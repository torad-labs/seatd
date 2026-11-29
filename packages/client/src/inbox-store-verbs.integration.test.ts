import { describe, expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { connectTo, HELLO, startRecordingDaemon } from "./_fake-daemon.ts";
import type { ClientFailure } from "./client-failure.ts";

/*
 * `resolveSession` and `inboxStatus` against a daemon that speaks protocol 1 by hand (35-durable-turn-inbox.md
 * section 6.8): what each call sends, how its reply reads, and `daemon-too-old` with nothing sent to a daemon that
 * does not list `durable-inbox`.
 */

const DESKTOP = "local_0b9f3c2e-6a1d-4e2f-9c3b-7d8e9f0a1b2c";

function helloWith(capabilities: readonly string[]): JsonValue {
  return {
    ok: true,
    result: { authenticated: true, protocolVersion: 1, capabilities, writeEnc: ["latin1", "base64"] },
  };
}

const DURABLE_HELLO = helloWith(["write-enc", "durable-inbox"]);

describe("resolveSession", () => {
  test("sends the reference as given and reads the seat, its run and its socket", async () => {
    const reply = {
      ok: true,
      result: {
        seat: "desk",
        name: "desk",
        run: 1_795_499_950_328,
        io: "pipe",
        inbox: "/r/inbox/desk.sock",
        desktopId: DESKTOP,
      },
    };
    const { daemon, seen } = startRecordingDaemon([reply], DURABLE_HELLO);
    const client = await connectTo(daemon);
    expect(await client.resolveSession({ desktopId: DESKTOP })).toEqual({
      ok: true,
      value: {
        kind: "resolved",
        seat: "desk",
        name: "desk",
        run: 1_795_499_950_328,
        io: "pipe",
        inbox: "/r/inbox/desk.sock",
        desktopId: DESKTOP,
        sessionId: undefined,
      },
    });
    expect(seen).toEqual([{ verb: "resolveSession", args: { desktopId: DESKTOP } }]);
    client.close();
    daemon.stop();
  });

  test("a refusal by name is a result, not a failure", async () => {
    const { daemon } = startRecordingDaemon(
      [{ ok: true, result: { refused: "session-not-held" } }],
      DURABLE_HELLO,
    );
    const client = await connectTo(daemon);
    expect(await client.resolveSession({ sessionId: "abc" })).toEqual({
      ok: true,
      value: { kind: "refused", reason: "session-not-held", detail: undefined, seat: undefined },
    });
    client.close();
    daemon.stop();
  });
});

describe("inboxStatus", () => {
  test("sends the seat and the id and reads the item's answers", async () => {
    const answers = [{ id: "m1", receipt: "accepted", ahead: 0, from: "chat-app" }];
    const { daemon, seen } = startRecordingDaemon(
      [{ ok: true, result: { seat: "eli", id: "m1", answers } }],
      DURABLE_HELLO,
    );
    const client = await connectTo(daemon);
    expect(await client.inboxStatus("eli", "m1")).toEqual({
      ok: true,
      value: { kind: "found", seat: "eli", id: "m1", answers, sent: undefined },
    });
    expect(seen).toEqual([{ verb: "inboxStatus", args: { seat: "eli", id: "m1" } }]);
    client.close();
    daemon.stop();
  });
});

describe("a daemon of revision 1", () => {
  test("both calls fail daemon-too-old and nothing is sent", async () => {
    const { daemon, seen } = startRecordingDaemon([], HELLO);
    const client = await connectTo(daemon);
    const tooOld: { readonly ok: false; readonly error: ClientFailure } = {
      ok: false,
      error: {
        kind: "refused",
        error: "MALFORMED",
        reason: "daemon-too-old: the daemon does not advertise durable-inbox",
      },
    };
    expect(await client.resolveSession({ seat: "eli" })).toEqual(tooOld);
    expect(await client.inboxStatus("eli", "m1")).toEqual(tooOld);
    expect(seen).toEqual([]);
    client.close();
    daemon.stop();
  });
});
