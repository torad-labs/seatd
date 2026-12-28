import { expect, test } from "bun:test";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { startDaemon } from "../commands/_inspect-daemon.ts";
import { makeRoot, type Ran, removeRoot, runCli } from "./_inbox-cli.ts";

/*
 * `seatd inbox status <seat> <id>` run as a caller runs it, the daemon a stand-in on a real unix socket that answers
 * the handshake and `inboxStatus` with the reply a test gives. It says how one message stands or ended: exit 0 with
 * every answer seatd gave, exit 6 for a message seatd cannot tell was read, exit 3 for an id it does not hold.
 */

const TOKEN_LENGTH = 64;
const TOKEN = "a".repeat(TOKEN_LENGTH);
const MAYBE_UNREAD_EXIT = 6;
const UNKNOWN_EXIT = 3;

const ACCEPTED: JsonObject = { id: "m-1", receipt: "accepted", ahead: 0, from: "cli" };
const HELD: JsonObject = {
  id: "m-1",
  receipt: "held",
  reason: "queued-mid-turn",
  since: "2026-01-02T03:04:05Z",
};
const SETTLED: readonly JsonObject[] = [
  ACCEPTED,
  { id: "m-1", receipt: "entering" },
  { id: "m-1", receipt: "entered", seatWasIdle: true },
  { id: "m-1", receipt: "settled" },
];
const UNCERTAIN: readonly JsonObject[] = [
  ACCEPTED,
  { id: "m-1", receipt: "entering" },
  {
    id: "m-1",
    receipt: "uncertain",
    reason: "write-unconfirmed",
    detail: "the turn was stopped before agy read it",
  },
];
/** The words as the store keeps them while the message is not over. */
const SENT: JsonObject = { text: "Ship it now", attachments: [], at: "2026-01-02T03:04:05Z" };

/** Runs `seatd inbox status` against a daemon that answers `result`, and gives what it was asked too. */
async function status(
  words: readonly string[],
  result: JsonValue,
): Promise<Ran & { readonly root: string; readonly asked: readonly JsonObject[] }> {
  const root = await makeRoot();
  const asked: JsonObject[] = [];
  const served = startDaemon(
    (request: JsonObject): JsonValue => {
      asked.push(request);
      return { ok: true, result };
    },
    { verb: "inboxStatus", root, capabilities: ["durable-inbox"] },
  );
  try {
    const ran = await runCli(root, words, { env: Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]) });
    return { ...ran, root, asked };
  } finally {
    served.stop();
    await removeRoot(root);
  }
}

test("a message that is not over is exit 0 with every answer so far, and is said to be not over", async () => {
  const found = { seat: "builder", id: "m-1", answers: [ACCEPTED, HELD], item: SENT };
  const ran = await status(["inbox", "status", "builder", "m-1"], found);
  expect(ran.asked).toEqual([{ verb: "inboxStatus", args: { seat: "builder", id: "m-1" } }]);
  expect(ran).toMatchObject({
    code: 0,
    err: [],
    out: ["builder m-1 held (not over)", "  accepted", "  held (queued-mid-turn)"],
  });
  const json = await status(["--json", "inbox", "status", "builder", "m-1"], found);
  expect(json.code).toBe(0);
  expect(JSON.parse(json.out[0] ?? "{}")).toEqual({
    ok: true,
    command: "inbox",
    action: "status",
    result: { ...found, receipt: "held" },
  });
});

test("a message that ended is exit 0 with its last answer, and is said to be over", async () => {
  const ran = await status(["inbox", "status", "builder", "m-1"], {
    seat: "builder",
    id: "m-1",
    answers: SETTLED,
  });
  expect(ran).toMatchObject({
    code: 0,
    err: [],
    out: ["builder m-1 settled (over)", "  accepted", "  entering", "  entered", "  settled"],
  });
});

test("a message that ended uncertain is exit 6 with the sentence and the command, and no text, since seatd keeps none", async () => {
  const found = { seat: "builder", id: "m-1", answers: UNCERTAIN };
  const ran = await status(["inbox", "status", "builder", "m-1"], found);
  expect(ran.code).toBe(MAYBE_UNREAD_EXIT);
  expect(ran.out).toEqual([]);
  expect(ran.err[0]).toEndWith(" builder may not have read message m-1");
  expect(ran.err.slice(1)).toEqual([
    "  seatd handed it to builder's program and saw no sign that the program read it (the turn was stopped before agy read it).",
    "  seatd keeps no text of a message that is over, so the words are yours to give.",
    "  To send it again under a new id:",
    `    seatd --root ${ran.root} inbox send --wait -- builder <text>`,
  ]);
  const json = await status(["--json", "inbox", "status", "builder", "m-1"], found);
  expect(json.code).toBe(MAYBE_UNREAD_EXIT);
  expect(json.err).toEqual([]);
  expect(JSON.parse(json.out[0] ?? "{}")).toMatchObject({
    ok: false,
    command: "inbox",
    action: "status",
    error: "UNCERTAIN",
    reason: "write-unconfirmed",
    result: {
      ...found,
      receipt: "uncertain",
      // The argv up to the text: the caller appends the words, which seatd no longer has.
      resend: ["seatd", "--root", json.root, "--json", "inbox", "send", "--wait", "--", "builder"],
    },
  });
});

test("an id seatd does not hold is exit 3, and says so", async () => {
  const ran = await status(["inbox", "status", "builder", "m-9"], { refused: "unknown-id", durable: true });
  expect(ran.code).toBe(UNKNOWN_EXIT);
  expect(ran.out).toEqual([]);
  expect(ran.err).toHaveLength(1);
  expect(ran.err[0]).toEndWith(
    " unknown-id: seatd holds no message m-9 for builder, either never stored or past its keeping",
  );
});
