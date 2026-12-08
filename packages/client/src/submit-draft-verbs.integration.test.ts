import { describe, expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { connectTo, HELLO, startRecordingDaemon } from "./_fake-daemon.ts";

/*
 * `submitDraft` against a daemon that speaks protocol 1 by hand: what a look and a press send, how their replies read, a refusal
 * passed on as the daemon gave it, and `daemon-too-old` with nothing sent to a daemon that does not list
 * `submit-draft`.
 */

const DRAFT_HELLO: JsonValue = {
  ok: true,
  result: {
    authenticated: true,
    protocolVersion: 1,
    capabilities: ["write-enc", "submit-draft"],
    writeEnc: ["latin1", "base64"],
  },
};

/** A draft id as a look gives it: 16 lowercase hex digits. */
const ID_DIGITS = 16;
const ID = "c".repeat(ID_DIGITS);

describe("submitDraft", () => {
  test("a look sends the seat alone and reads the draft's text, its id and that the box is scrolled past its start", async () => {
    const { daemon, seen } = startRecordingDaemon(
      [
        {
          ok: true,
          result: {
            outcome: "draft",
            enterPresses: 0,
            screenHash: "1e",
            draft: { id: ID, text: "fix the tests", scrolledPastStart: true },
          },
        },
      ],
      DRAFT_HELLO,
    );
    const client = await connectTo(daemon);
    expect(await client.submitDraft({ seat: "agent" })).toEqual({
      ok: true,
      value: {
        outcome: "draft",
        enterPresses: 0,
        screenHash: "1e",
        draft: { id: ID, text: "fix the tests", isScrolledPastStart: true },
      },
    });
    expect(seen).toEqual([{ verb: "submitDraft", args: { seat: "agent" } }]);
    client.close();
    daemon.stop();
  });

  test("a press sends the seat and the draft's id and reads the outcome, the Enter presses and the hash", async () => {
    const { daemon, seen } = startRecordingDaemon(
      [{ ok: true, result: { outcome: "submitted", enterPresses: 1, screenHash: "1f" } }],
      DRAFT_HELLO,
    );
    const client = await connectTo(daemon);
    expect(await client.submitDraft({ seat: "agent", draft: ID })).toEqual({
      ok: true,
      value: { outcome: "submitted", enterPresses: 1, screenHash: "1f", draft: undefined },
    });
    expect(seen).toEqual([{ verb: "submitDraft", args: { seat: "agent", draft: ID } }]);
    client.close();
    daemon.stop();
  });
});

describe("submitDraft refused", () => {
  test("a refusal reaches the caller with the daemon's code and reason", async () => {
    const { daemon } = startRecordingDaemon(
      [{ ok: false, error: "UNKNOWN_SEAT", reason: "no screen for seat: ghost" }],
      DRAFT_HELLO,
    );
    const client = await connectTo(daemon);
    expect(await client.submitDraft({ seat: "ghost" })).toEqual({
      ok: false,
      error: { kind: "refused", error: "UNKNOWN_SEAT", reason: "no screen for seat: ghost" },
    });
    client.close();
    daemon.stop();
  });

  test("a daemon without submit-draft is told daemon-too-old and is sent nothing", async () => {
    const { daemon, seen } = startRecordingDaemon([], HELLO);
    const client = await connectTo(daemon);
    expect(await client.submitDraft({ seat: "agent" })).toEqual({
      ok: false,
      error: {
        kind: "refused",
        error: "MALFORMED",
        reason: "daemon-too-old: the daemon does not advertise submit-draft",
      },
    });
    expect(seen).toEqual([]);
    client.close();
    daemon.stop();
  });
});
