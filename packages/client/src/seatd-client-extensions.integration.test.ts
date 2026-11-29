import { describe, expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { malformed, ok, type ParseResult } from "@seatd/protocol/protocol-result";
import { objectOf } from "@seatd/protocol/result-field-readers";
import { connectTo, startRecordingDaemon, TOKEN } from "./_fake-daemon.ts";

/** An extension's verbs, through `call` (17-evaluation-layer.md section 6.4), against a daemon that speaks protocol 1 by hand. */

/** The count an extension's spawn reply carries past the core's fields. */
const PROBE_COUNT = 7;

/** A test extension's reader: its `note` verb answers the text it noted. */
function readNoted(result: JsonValue): ParseResult<string> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const { noted } = shape.value;
  if (typeof noted === "string") {
    return ok(noted);
  }
  return malformed("reply has no noted");
}

describe("an extension's verbs, through call (17-evaluation-layer.md section 6.4)", () => {
  test("a verb goes out with the arguments given, or none, and its reply is read by the caller's reader", async () => {
    const { daemon, seen } = startRecordingDaemon([
      { ok: true, result: { noted: "hello" } },
      { ok: true, result: { noted: "" } },
    ]);
    const client = await connectTo(daemon);

    expect(await client.call("note", { args: { text: "hello" }, read: readNoted })).toEqual({
      ok: true,
      value: "hello",
    });
    expect(await client.call("audit", { read: readNoted })).toEqual({ ok: true, value: "" });
    expect(seen).toEqual([{ verb: "note", args: { text: "hello" } }, { verb: "audit" }]);

    client.close();
    daemon.stop();
  });

  test("a daemon that does not run the extension refuses its verb as an unknown one, and the caller hears its refusal", async () => {
    const { daemon } = startRecordingDaemon([
      { ok: false, error: "MALFORMED", reason: "note is not a registered verb" },
    ]);
    const client = await connectTo(daemon);

    expect(await client.call("note", { args: { text: "hello" }, read: readNoted })).toEqual({
      ok: false,
      error: { kind: "refused", error: "MALFORMED", reason: "note is not a registered verb" },
    });

    client.close();
    daemon.stop();
  });

  test("a reply the caller's reader cannot take is a protocol failure, as a core verb's is", async () => {
    const { daemon } = startRecordingDaemon([{ ok: true, result: { text: "hello" } }]);
    const client = await connectTo(daemon);

    expect(await client.call("note", { args: { text: "hello" }, read: readNoted })).toEqual({
      ok: false,
      error: { kind: "protocol", reason: "reply has no noted" },
    });

    client.close();
    daemon.stop();
  });
});

describe("an extension's fields on a spawn or a start", () => {
  test("a spawn's or a start's extension fields are the keys past the core's, in order, with their values as sent", async () => {
    const spawned = { seat: "builder-a", pid: 4242, token: TOKEN };
    const { daemon } = startRecordingDaemon([
      { ok: true, result: { ...spawned, probeId: "p-1", probeCount: PROBE_COUNT } },
      { ok: true, result: spawned },
      { ok: true, result: { ...spawned, wakeSent: true, warnings: [], probeMeta: { id: "p-2" } } },
    ]);
    const client = await connectTo(daemon);

    const labeled = await client.spawn({ seat: "builder-a", provider: "claude", episodeLabel: "ep-1" });
    const plain = await client.spawn({ seat: "builder-a", provider: "claude" });
    const started = await client.start({ seat: "builder-a" });
    expect(labeled.ok && labeled.value.extensionFields).toEqual([
      ["probeId", "p-1"],
      ["probeCount", PROBE_COUNT],
    ]);
    expect(plain.ok && plain.value.extensionFields).toEqual([]);
    expect(started.ok && started.value.extensionFields).toEqual([["probeMeta", { id: "p-2" }]]);

    client.close();
    daemon.stop();
  });
});
