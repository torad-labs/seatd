import { describe, expect, test } from "bun:test";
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

describe("the builds a client hears from a daemon", () => {
  test("a daemon whose hello does not list builds is never asked, and names no build", async () => {
    const { daemon, seen } = startRecordingDaemon([], HELLO);
    try {
      const client = await connectTo(daemon);
      try {
        expect(await daemonBuildsOf(client)).toEqual({ kind: "older" });
        expect(seen).toEqual([]);
      } finally {
        client.close();
      }
    } finally {
      daemon.stop();
    }
  });

  test("a daemon whose hello lists builds is asked, and its build and its holder's are read", async () => {
    const reply = { ok: true, result: { daemon: buildIdentityWire(DAEMON_BUILD), holder: null } };
    const { daemon, seen } = startRecordingDaemon([reply], BUILDS_HELLO);
    try {
      const client = await connectTo(daemon);
      try {
        expect(await daemonBuildsOf(client)).toEqual({ kind: "named", daemon: DAEMON_BUILD, holder: null });
        expect(seen.map((frame) => frame.verb)).toEqual(["builds"]);
      } finally {
        client.close();
      }
    } finally {
      daemon.stop();
    }
  });

  test("a daemon whose hello lists builds but whose answer fails could not be asked, and is not an older one", async () => {
    const refusal = { ok: false, error: "INTERNAL", reason: "the store is closed" };
    const { daemon } = startRecordingDaemon([refusal], BUILDS_HELLO);
    try {
      const client = await connectTo(daemon);
      try {
        const heard = await daemonBuildsOf(client);
        expect(heard.kind).toBe("unasked");
        expect(heard.kind === "unasked" && heard.reason).toContain("the store is closed");
      } finally {
        client.close();
      }
    } finally {
      daemon.stop();
    }
  });
});
