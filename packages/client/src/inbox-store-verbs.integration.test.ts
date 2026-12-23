import { describe, expect, test } from "bun:test";
import { connectTo, HELLO, startRecordingDaemon } from "./_fake-daemon.ts";
import type { ClientFailure } from "./client-failure.ts";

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
