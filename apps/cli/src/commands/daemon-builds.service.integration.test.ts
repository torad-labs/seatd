import { expect, test } from "bun:test";
import { type BuildIdentity, buildIdentityWire } from "@seatd/protocol/build-identity";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { connectTo, HELLO, startRecordingDaemon } from "../../../../packages/client/src/_fake-daemon.ts";
import { daemonBuildsOf } from "./daemon-builds.service.ts";

/*
 * A new client against an older daemon and a newer one, over a real socket: the client asks `builds` only of a
 * daemon whose hello lists it, so a daemon from before build identities never receives a verb it does not know.
 */

/** A daemon's hello that lists `builds` after the protocol 1 names. */
const BUILDS_HELLO: JsonValue = {
  ok: true,
  result: {
    authenticated: true,
    protocolVersion: 1,
    capabilities: ["attach-event-diverged", "attach-stream", "viewport-attach", "write-enc", "builds"],
    writeEnc: ["latin1", "base64"],
  },
};
const DAEMON_BUILD: BuildIdentity = {
  kind: "built",
  version: "0.2.0",
  commit: "one",
  dirty: false,
  bun: "1.4.5",
  id: "one-build",
};

test("the hello gates the builds request; a missing capability, named build and refused read remain distinguishable", async () => {
  const reply = { ok: true, result: { daemon: buildIdentityWire(DAEMON_BUILD), holder: null } };
  const refusal = { ok: false, error: "INTERNAL", reason: "the store is closed" };
  for (const [hello, replies, expected, verbs] of [
    [HELLO, [], { kind: "older" }, []],
    [BUILDS_HELLO, [reply], { kind: "named", daemon: DAEMON_BUILD, holder: null }, ["builds"]],
    [
      BUILDS_HELLO,
      [refusal],
      { kind: "unasked", reason: expect.stringContaining("the store is closed") },
      ["builds"],
    ],
  ] as const) {
    const { daemon, seen } = startRecordingDaemon([...replies], hello);
    try {
      const client = await connectTo(daemon);
      try {
        expect(await daemonBuildsOf(client), expected.kind).toEqual(expected);
        expect(
          seen.map((frame) => frame.verb),
          expected.kind,
        ).toEqual([...verbs]);
      } finally {
        client.close();
      }
    } finally {
      daemon.stop();
    }
  }
});
