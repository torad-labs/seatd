import { describe, expect, test } from "bun:test";
import { connectTo, startFleetDaemon, startRecordingDaemon } from "./_fake-daemon.ts";

/** `sendMessage` with `verbatim`: a person's own turn, sent only to a daemon that reads it (15-fleet-commands.md section 4.3). */
describe("a verbatim turn", () => {
  const VerbatimHello = {
    ok: true,
    result: {
      authenticated: true,
      protocolVersion: 1,
      capabilities: ["attach-stream", "write-enc", "seat-messaging", "verbatim-turn"],
      writeEnc: ["latin1", "base64"],
    },
  };

  test("goes to a daemon that lists verbatim-turn with its text as given", async () => {
    const { daemon, seen } = startRecordingDaemon(
      [{ ok: true, result: { messageId: "m-9", state: "queued" } }],
      VerbatimHello,
    );
    const client = await connectTo(daemon);
    expect(await client.sendMessage({ seat: "builder-a", text: "one\ntwo", verbatim: true })).toEqual({
      ok: true,
      value: { messageId: "m-9", state: "queued" },
    });
    expect(seen).toEqual([
      { verb: "sendMessage", args: { seat: "builder-a", text: "one\ntwo", verbatim: true } },
    ]);
    client.close();
    daemon.stop();
  });

  test("submit with a queue key sends one verbatim turn and returns its tracking receipt", async () => {
    const result = { messageId: "m-11", state: "queued" };
    const { daemon, seen } = startRecordingDaemon([{ ok: true, result }], VerbatimHello);
    const client = await connectTo(daemon);
    const request = { seat: "seat_11", text: "one\ntwo", queueKey: "turn-23" };
    expect(await client.submit(request)).toMatchObject({
      ok: true,
      value: { isSubmitted: false, attempts: 0, queued: result },
    });
    expect(seen).toEqual([
      {
        verb: "sendMessage",
        args: { seat: request.seat, text: request.text, idempotencyKey: request.queueKey, verbatim: true },
      },
    ]);
    client.close();
    daemon.stop();
  });

  test("is never sent to a daemon without verbatim-turn, which would stamp it and fold its lines", async () => {
    const { daemon, seen } = startFleetDaemon([]);
    const client = await connectTo(daemon);
    const outcome = await client.sendMessage({ seat: "builder-a", text: "one\ntwo", verbatim: true });
    expect(outcome.ok).toBe(false);
    expect(seen).toEqual([]);
    client.close();
    daemon.stop();
  });
});
