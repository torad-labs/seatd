import { describe, expect, test } from "bun:test";
import { accepts, refusal } from "./_verb-result-rows.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { readStopResult } from "./verb-results-lifecycle.ts";
import { VERB_NAMES, VERB_TABLE } from "./verbs.ts";
import { ATTACH_TOKEN_MINT } from "./verbs-session.ts";

/**
 * The verbs the port shipped, in the table's order: its first lines. A later verb's own file's test reads
 * its replies, a reply with a field this build does not know among them.
 */
const shippedVerbs: readonly string[] = [
  "spawn",
  "write",
  "submit",
  "readScreen",
  "resize",
  "signal",
  "kill",
  "attach",
  "subscribe",
  "list",
  "alive",
  "quiesce",
  "whoami",
  "attach_token_mint",
  "declare",
  "undeclare",
  "start",
  "stop",
  "resume",
  "restart",
  "recover",
  "sendMessage",
  "deliveryStatus",
  "status",
  "identify",
];

describe("the reader table", () => {
  test("every verb in the table has a reader", () => {
    expect<unknown>(VERB_NAMES.slice(0, shippedVerbs.length)).toEqual([...shippedVerbs]);
    for (const verb of VERB_NAMES) {
      expect(typeof VERB_TABLE[verb].readResult).toBe("function");
    }
  });

  test("stop answers in kill's shape, and resume and restart answer as start does", () => {
    expect<unknown>(VERB_TABLE.stop.readResult({ killed: true })).toEqual(accepts({ isKilled: true }));
    expect<unknown>(VERB_TABLE.stop.readResult({ killed: false })).toEqual(accepts({ isKilled: false }));
    const started = { seat: "builder-a", pid: 9, token: "t", wakeSent: true, warnings: [] };
    expect<unknown>(VERB_TABLE.resume.readResult(started)).toEqual(VERB_TABLE.start.readResult(started));
    expect<unknown>(VERB_TABLE.restart.readResult(started)).toEqual(VERB_TABLE.start.readResult(started));
  });

  test("a stop that does not say whether it killed is unreadable, while the legacy kill keeps its default", () => {
    expect<unknown>(VERB_TABLE.stop.readResult({})).toEqual(refusal("reply has no killed"));
    expect<unknown>(readStopResult({ killed: "yes" })).toEqual(refusal("reply has no killed"));
    expect<unknown>(VERB_TABLE.kill.readResult({})).toEqual(accepts({ isKilled: false }));
  });

  test("a reader reads the reply its own verb produces", () => {
    expect<unknown>(VERB_TABLE.kill.readResult({ killed: true })).toEqual(accepts({ isKilled: true }));
    expect<unknown>(VERB_TABLE.alive.readResult({ alive: false })).toEqual(accepts({ isAlive: false }));
    expect<unknown>(VERB_TABLE.whoami.readResult({ seat: "host" })).toEqual(accepts({ seat: "host" }));
    expect<unknown>(VERB_TABLE.identify.readResult({ seat: "grader-7" })).toEqual(
      accepts({ seat: "grader-7" }),
    );
    expect<unknown>(VERB_TABLE.identify.readResult({})).toEqual(refusal("reply has no seat"));
  });
});

/** A token is this many hex characters long. */
const TOKEN_LENGTH = 64;
const TOKEN = "a".repeat(TOKEN_LENGTH);

const deliveryReply: JsonObject = {
  messageId: "m-1",
  sender: "host",
  recipient: "builder-a",
  text: "host: hi",
  normalizedHash: "abc",
  idempotencyKey: null,
  state: "queued",
  attempts: 0,
  failureReason: null,
  baselineBytes: null,
  priorMatches: 0,
  enqueuedAt: 1,
  updatedAt: 2,
  lastCheck: null,
};

const statusReply: JsonObject = {
  seat: "builder-a",
  process: { pid: 1, hasExited: false, exitCode: null, signal: null },
  processSource: "process",
  screen: null,
  screenSource: "none",
  episode: null,
  episodeSource: "none",
  declaration: null,
  declarationSource: "none",
  lastAssistant: { text: "x", source: "none" },
};

const spawnedReply: JsonObject = { seat: "a", pid: 1, token: TOKEN };
const startedReply: JsonObject = { ...spawnedReply, wakeSent: true, warnings: [] };
const viewport: JsonObject = { cols: 80, rows: 24, canonicalCols: 80, canonicalRows: 24 };

/**
 * One verb's reader, a reply it takes whole, and where the reply has rows or sections, the same reply with
 * a field this build does not know inside one of them.
 */
interface VerbReply {
  readonly verb: string;
  read(result: JsonValue): unknown;
  readonly reply: JsonObject;
  readonly withFieldInside?: JsonObject;
}

const verbReplies: readonly VerbReply[] = [
  { verb: "spawn", read: VERB_TABLE.spawn.readResult, reply: spawnedReply },
  { verb: "write", read: VERB_TABLE.write.readResult, reply: {} },
  {
    verb: "submit",
    read: VERB_TABLE.submit.readResult,
    reply: { submitted: true, attempts: 1, screenHash: "h" },
  },
  { verb: "readScreen", read: VERB_TABLE.readScreen.readResult, reply: { frame: "x", hash: "h" } },
  { verb: "resize", read: VERB_TABLE.resize.readResult, reply: {} },
  { verb: "signal", read: VERB_TABLE.signal.readResult, reply: {} },
  { verb: "kill", read: VERB_TABLE.kill.readResult, reply: { killed: true } },
  {
    verb: "attach",
    read: VERB_TABLE.attach.readResult,
    reply: { attached: true, seat: "a", writeEnc: ["latin1"], viewport },
    withFieldInside: {
      attached: true,
      seat: "a",
      writeEnc: ["latin1"],
      viewport: { ...viewport, crop: "top" },
    },
  },
  { verb: "subscribe", read: VERB_TABLE.subscribe.readResult, reply: { subscribed: true, seat: "a" } },
  {
    verb: "list",
    read: VERB_TABLE.list.readResult,
    reply: { seats: [{ seat: "a", pid: 1, exited: false }] },
    withFieldInside: { seats: [{ seat: "a", pid: 1, exited: false, cgroup: "x" }] },
  },
  { verb: "alive", read: VERB_TABLE.alive.readResult, reply: { alive: true } },
  { verb: "quiesce", read: VERB_TABLE.quiesce.readResult, reply: { quiesced: true } },
  { verb: "whoami", read: VERB_TABLE.whoami.readResult, reply: { seat: "host" } },
  {
    verb: ATTACH_TOKEN_MINT,
    read: VERB_TABLE[ATTACH_TOKEN_MINT].readResult,
    reply: { token: TOKEN, principal: "attach", seat: "a", mintId: "i", expiresAtMs: 5 },
  },
  { verb: "declare", read: VERB_TABLE.declare.readResult, reply: { seat: "a", updated: false } },
  { verb: "undeclare", read: VERB_TABLE.undeclare.readResult, reply: { seat: "a", removed: true } },
  { verb: "start", read: VERB_TABLE.start.readResult, reply: startedReply },
  { verb: "stop", read: VERB_TABLE.stop.readResult, reply: { killed: true } },
  { verb: "resume", read: VERB_TABLE.resume.readResult, reply: startedReply },
  { verb: "restart", read: VERB_TABLE.restart.readResult, reply: startedReply },
  {
    verb: "recover",
    read: VERB_TABLE.recover.readResult,
    reply: { recovered: [{ seat: "a", pid: 1, wakeSent: true }], failed: [{ seat: "b", reason: "r" }] },
    withFieldInside: {
      recovered: [{ seat: "a", pid: 1, wakeSent: true, attempts: 2 }],
      failed: [{ seat: "b", reason: "r", code: "X" }],
    },
  },
  {
    verb: "sendMessage",
    read: VERB_TABLE.sendMessage.readResult,
    reply: { messageId: "m-1", state: "queued" },
  },
  { verb: "deliveryStatus", read: VERB_TABLE.deliveryStatus.readResult, reply: deliveryReply },
  {
    verb: "status",
    read: VERB_TABLE.status.readResult,
    reply: statusReply,
    withFieldInside: {
      ...statusReply,
      process: { pid: 1, hasExited: false, exitCode: null, signal: null, cpuMillis: 4 },
      lastAssistant: { text: "x", source: "none", confidence: 0.4 },
    },
  },
  { verb: "identify", read: VERB_TABLE.identify.readResult, reply: { seat: "grader-7" } },
];

/** The verbs whose readers hand an unknown top-level field on, as a record kept as written. */
const KEEPS_EXTENSION_FIELDS: readonly string[] = ["spawn", "start", "resume", "restart"];
const keepers = verbReplies.filter((row) => KEEPS_EXTENSION_FIELDS.includes(row.verb));
const others = verbReplies.filter((row) => !KEEPS_EXTENSION_FIELDS.includes(row.verb));
const sections = verbReplies.filter((row) => row.withFieldInside !== undefined);

const ADDED = { addedByNewerDaemon: { anything: [1, "two"] } };

describe("a reply with a field this build does not know", () => {
  test("the table holds a reply for every shipped verb", () => {
    expect(verbReplies.map((row) => row.verb)).toEqual([...shippedVerbs]);
  });

  test.each(others)("$verb reads as it does without the field when the field ends the reply", (row) => {
    expect(row.read({ ...row.reply, ...ADDED })).toEqual(row.read(row.reply));
  });

  test.each(keepers)("$verb keeps the field as written, among the fields the core does not read", (row) => {
    expect(row.read({ ...row.reply, ...ADDED })).toMatchObject({
      ok: true,
      value: { extensionFields: [["addedByNewerDaemon", ADDED.addedByNewerDaemon]] },
    });
  });

  test.each(sections)(
    "$verb reads as it does without the field when the field sits in a row or a section",
    (row) => {
      expect(row.read(row.withFieldInside ?? null)).toEqual(row.read(row.reply));
    },
  );
});
