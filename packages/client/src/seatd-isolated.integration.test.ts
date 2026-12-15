import { expect, test } from "bun:test";
import { VERB_TABLE } from "@seatd/protocol/verbs";
import { connectTo, startRecordingDaemon } from "./_fake-daemon.ts";

test("a protocol 1 daemon without isolated seats receives neither new requests nor a fallback spawn", async () => {
  const { daemon, seen } = startRecordingDaemon([]);
  const client = await connectTo(daemon);
  try {
    for (const verb of ["spawnIsolated", "isolationStatus", "isolationReconcile"] as const) {
      const reply = await client.call(verb, { args: {}, read: VERB_TABLE[verb].readResult });
      expect(reply.ok).toBe(false);
      expect(JSON.stringify(reply)).toContain("BACKEND_DENIED");
    }
    expect(seen).toEqual([]);
  } finally {
    client.close();
    daemon.stop();
  }
});
