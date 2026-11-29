import { describe, expect, test } from "bun:test";
import { connectTo, startFleetDaemon } from "./_fake-daemon.ts";

describe("sendMessage delivery choice", () => {
  test("an explicit terminal delivery choice is sent on the wire", async () => {
    const { daemon, seen } = startFleetDaemon([{ ok: true, result: { messageId: "m-2", state: "queued" } }]);
    const client = await connectTo(daemon);

    expect(
      await client.sendMessage({ seat: "builder-a", text: "the user's turn", delivery: "terminal" }),
    ).toEqual({ ok: true, value: { messageId: "m-2", state: "queued" } });
    expect(seen).toEqual([
      { verb: "sendMessage", args: { seat: "builder-a", text: "the user's turn", delivery: "terminal" } },
    ]);

    client.close();
    daemon.stop();
  });
});
