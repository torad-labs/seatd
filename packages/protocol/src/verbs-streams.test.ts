import { describe, expect, test } from "bun:test";
import { accepts, refusal, runRows } from "./_verb-argument-rows.ts";
import type { JsonObject } from "./json-value.types.ts";
import { VERB_TABLE } from "./verbs.ts";

/** `ab` repeated this many times is a 64-character token. */
const TOKEN_PAIRS = 32;

describe("attach", () => {
  runRows(VERB_TABLE.attach.parseArguments, [
    { name: "no args at all", args: undefined, expected: refusal("attach requires seat arg") },
    { name: "an absent seat", args: {}, expected: refusal("attach requires seat arg") },
    {
      name: "a seat that is not a string",
      args: { seat: 7 },
      expected: refusal("attach requires seat arg"),
    },
    {
      name: "a seat alone attaches to the raw stream",
      args: { seat: "builder-a" },
      expected: accepts({ seat: "builder-a", viewport: undefined, shouldRestoreInputModes: false }),
    },
    {
      name: "a viewport object asks for a crop",
      args: { seat: "builder-a", viewport: { cols: 80, rows: 24 } },
      expected: accepts({
        seat: "builder-a",
        viewport: { cols: 80, rows: 24 },
        shouldRestoreInputModes: false,
      }),
    },
    {
      name: "a null viewport is the raw stream",
      args: { seat: "builder-a", viewport: null },
      expected: accepts({ seat: "builder-a", viewport: undefined, shouldRestoreInputModes: false }),
    },
    {
      name: "a viewport that is not an object still asks for a crop, and fails the grid validator there",
      args: { seat: "builder-a", viewport: 7 },
      expected: accepts({
        seat: "builder-a",
        viewport: { cols: undefined, rows: undefined },
        shouldRestoreInputModes: false,
      }),
    },
    {
      name: "a viewport missing an axis is handed over with that axis absent",
      args: { seat: "builder-a", viewport: { cols: 80 } },
      expected: accepts({
        seat: "builder-a",
        viewport: { cols: 80, rows: undefined },
        shouldRestoreInputModes: false,
      }),
    },
  ]);
});

for (const verb of ["attach", "watch"] as const) {
  test(`${verb} restores input modes only on an explicit boolean opt-in, independently of geometry`, () => {
    for (const inputModes of [undefined, false, true]) {
      let args: JsonObject = { seat: "builder-a" };
      if (inputModes !== undefined) {
        args = { ...args, inputModes };
      }
      expect(VERB_TABLE[verb].parseArguments(args)).toEqual({
        ok: true,
        value: { seat: "builder-a", viewport: undefined, shouldRestoreInputModes: inputModes === true },
      });
      const viewport = { cols: 100, rows: 30 };
      expect(VERB_TABLE[verb].parseArguments({ ...args, viewport })).toEqual({
        ok: true,
        value: { seat: "builder-a", viewport, shouldRestoreInputModes: inputModes === true },
      });
    }
  });

  test(`${verb} refuses a non-boolean inputModes field without changing seat validation`, () => {
    for (const inputModes of [null, "true", 1, {}, []]) {
      expect(VERB_TABLE[verb].parseArguments({ seat: "builder-a", inputModes })).toEqual({
        ok: false,
        error: { code: "MALFORMED", reason: `${verb} inputModes must be a boolean` },
      });
    }
    expect(VERB_TABLE[verb].parseArguments({ inputModes: "true" })).toEqual({
      ok: false,
      error: { code: "MALFORMED", reason: `${verb} requires seat arg` },
    });
  });
}

describe("subscribe", () => {
  runRows(VERB_TABLE.subscribe.parseArguments, [
    { name: "no args at all", args: undefined, expected: refusal("subscribe requires seat arg") },
    { name: "an absent seat", args: {}, expected: refusal("subscribe requires seat arg") },
    {
      name: "a seat alone is a plain subscribe",
      args: { seat: "builder-a" },
      expected: accepts({ seat: "builder-a", isExitDetailed: false }),
    },
    {
      name: "exitDetail true asks for the detailed exit",
      args: { seat: "builder-a", exitDetail: true },
      expected: accepts({ seat: "builder-a", isExitDetailed: true }),
    },
    {
      name: "exitDetail false is a plain subscribe",
      args: { seat: "builder-a", exitDetail: false },
      expected: accepts({ seat: "builder-a", isExitDetailed: false }),
    },
    {
      name: "an exitDetail that is a string is refused",
      args: { seat: "builder-a", exitDetail: "true" },
      expected: refusal("subscribe exitDetail must be a boolean"),
    },
    {
      name: "an exitDetail that is null is refused",
      args: { seat: "builder-a", exitDetail: null },
      expected: refusal("subscribe exitDetail must be a boolean"),
    },
    {
      name: "the seat is read first, so a frame wrong in both reports the seat",
      args: { exitDetail: 1 },
      expected: refusal("subscribe requires seat arg"),
    },
  ]);
});

describe("alive", () => {
  runRows(VERB_TABLE.alive.parseArguments, [
    { name: "an absent seat", args: {}, expected: refusal("missing seat") },
    { name: "a seat", args: { seat: "builder-a" }, expected: accepts({ seat: "builder-a" }) },
  ]);
});

describe("attach_token_mint", () => {
  runRows(VERB_TABLE.attach_token_mint.parseArguments, [
    { name: "an absent seat", args: {}, expected: refusal("missing seat") },
    { name: "a seat", args: { seat: "builder-a" }, expected: accepts({ seat: "builder-a" }) },
  ]);
});

describe("the verbs that take nothing", () => {
  runRows(VERB_TABLE.list.parseArguments, [
    { name: "list with no args", args: undefined, expected: accepts({}) },
    { name: "list ignores args it has no use for", args: { seat: "builder-a" }, expected: accepts({}) },
  ]);
  runRows(VERB_TABLE.quiesce.parseArguments, [
    { name: "quiesce with no args", args: undefined, expected: accepts({}) },
  ]);
});

describe("identify", () => {
  runRows(VERB_TABLE.identify.parseArguments, [
    {
      name: "a token",
      args: { token: "ab".repeat(TOKEN_PAIRS) },
      expected: accepts({ token: "ab".repeat(TOKEN_PAIRS) }),
    },
    {
      name: "an empty token, which only the daemon can refuse",
      args: { token: "" },
      expected: accepts({ token: "" }),
    },
    { name: "no args", args: undefined, expected: refusal("identify requires a token string") },
    { name: "no token", args: { seat: "builder-a" }, expected: refusal("identify requires a token string") },
    { name: "a numeric token", args: { token: 7 }, expected: refusal("identify requires a token string") },
    { name: "a null token", args: { token: null }, expected: refusal("identify requires a token string") },
  ]);
});

describe("sendMessage", () => {
  runRows(VERB_TABLE.sendMessage.parseArguments, [
    { name: "an absent seat", args: { text: "hi" }, expected: refusal("missing seat") },
    { name: "an absent text", args: { seat: "builder-a" }, expected: refusal("missing text") },
    {
      name: "a text that is not a string",
      args: { seat: "builder-a", text: 7 },
      expected: refusal("missing text"),
    },
    {
      name: "a seat and a text are all it takes",
      args: { seat: "builder-a", text: "hello there" },
      expected: accepts({ seat: "builder-a", text: "hello there", idempotencyKey: undefined }),
    },
    {
      name: "the text reaches the daemon untouched, newlines included, because stamping is the daemon's",
      args: { seat: "builder-a", text: "line one\n  line two" },
      expected: accepts({ seat: "builder-a", text: "line one\n  line two", idempotencyKey: undefined }),
    },
    {
      name: "an idempotency key is carried through",
      args: { seat: "builder-a", text: "hi", idempotencyKey: "k-1" },
      expected: accepts({ seat: "builder-a", text: "hi", idempotencyKey: "k-1" }),
    },
    {
      name: "an idempotency key of the wrong type is refused, so a repeat is not queued twice by mistake",
      args: { seat: "builder-a", text: "hi", idempotencyKey: 1 },
      expected: refusal("idempotencyKey must be a string"),
    },
    {
      name: "a null idempotency key is not given",
      args: { seat: "builder-a", text: "hi", idempotencyKey: null },
      expected: accepts({ seat: "builder-a", text: "hi", idempotencyKey: undefined }),
    },
  ]);
});

describe("deliveryStatus", () => {
  runRows(VERB_TABLE.deliveryStatus.parseArguments, [
    { name: "an absent message id", args: {}, expected: refusal("missing messageId") },
    {
      name: "a message id that is not a string",
      args: { messageId: 7 },
      expected: refusal("missing messageId"),
    },
    { name: "a message id", args: { messageId: "m-1" }, expected: accepts({ messageId: "m-1" }) },
  ]);
});

describe("recover", () => {
  runRows(VERB_TABLE.recover.parseArguments, [
    { name: "recover with no args", args: undefined, expected: accepts({}) },
    { name: "recover takes no seat, so one is ignored", args: { seat: "builder-a" }, expected: accepts({}) },
  ]);
});
