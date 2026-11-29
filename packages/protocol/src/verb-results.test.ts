import { describe, expect, test } from "bun:test";
import { accepts, refusal, runRows } from "./_verb-result-rows.ts";
import { readAliveResult, readQuiesceResult } from "./verb-results-roster.ts";
import {
  readEmptyResult,
  readKillResult,
  readReadScreenResult,
  readResizeResult,
  readSubmitResult,
} from "./verb-results-seat-input.ts";
import { readAttachTokenMintResult } from "./verb-results-session.ts";
import { readSpawnResult } from "./verb-results-spawn.ts";

/** An attach or seat token is 64 characters. */
const TOKEN_LENGTH = 64;
/** An extension field whose value is a number, which the core passes on as sent. */
const PROBE_ID = 7;

describe("spawn", () => {
  runRows(readSpawnResult, [
    {
      name: "a daemon with no extension answers the core's three fields and no extension field",
      result: { seat: "builder-a", pid: 4242, token: "a".repeat(TOKEN_LENGTH) },
      expected: accepts({
        seat: "builder-a",
        pid: 4242,
        token: "a".repeat(TOKEN_LENGTH),
        extensionFields: [],
      }),
    },
    {
      name: "the fields an extension appended after the core's are read in the reply's order",
      result: { seat: "builder-a", pid: 4242, token: "a".repeat(TOKEN_LENGTH), probeId: "p-1", lane: "b" },
      expected: accepts({
        seat: "builder-a",
        pid: 4242,
        token: "a".repeat(TOKEN_LENGTH),
        extensionFields: [
          ["probeId", "p-1"],
          ["lane", "b"],
        ],
      }),
    },
    {
      name: "a key beyond the core's is passed on with its value as sent, whatever its type, for its extension's client to judge",
      result: {
        seat: "builder-a",
        pid: 4242,
        token: "a".repeat(TOKEN_LENGTH),
        probeId: PROBE_ID,
        later: { a: 1 },
      },
      expected: accepts({
        seat: "builder-a",
        pid: 4242,
        token: "a".repeat(TOKEN_LENGTH),
        extensionFields: [
          ["probeId", PROBE_ID],
          ["later", { a: 1 }],
        ],
      }),
    },
    { name: "a reply that is not an object", result: 7, expected: refusal("reply result is not an object") },
    { name: "a reply with no pid", result: { seat: "builder-a" }, expected: refusal("reply has no pid") },
    {
      name: "a reply with no token",
      result: { seat: "builder-a", pid: 4242 },
      expected: refusal("reply has no token"),
    },
  ]);
});

describe("write, signal and a canonical resize", () => {
  test("an empty result is read as an empty result", () => {
    expect<unknown>(readEmptyResult()).toEqual(accepts({}));
  });
});

describe("submit", () => {
  runRows(readSubmitResult, [
    {
      name: "a submitted line",
      result: { submitted: true, attempts: 2, screenHash: "abc" },
      expected: accepts({ isSubmitted: true, attempts: 2, screenHash: "abc" }),
    },
    {
      name: "a line that never landed",
      result: { submitted: false, attempts: 5, screenHash: "abc" },
      expected: accepts({ isSubmitted: false, attempts: 5, screenHash: "abc" }),
    },
    {
      name: "a reply with no attempts",
      result: { submitted: true, screenHash: "abc" },
      expected: refusal("reply has no attempts"),
    },
  ]);
});

describe("readScreen", () => {
  runRows(readReadScreenResult, [
    {
      name: "a screen and its hash",
      result: { frame: "a line\n", hash: "abc" },
      expected: accepts({ frame: "a line\n", hash: "abc" }),
    },
    {
      name: "a hash that has not moved since the caller last read it",
      result: { unchanged: true, hash: "abc" },
      expected: accepts({ isUnchanged: true, hash: "abc" }),
    },
    { name: "a reply with no hash", result: { frame: "x" }, expected: refusal("reply has no hash") },
    { name: "a reply with neither", result: { hash: "abc" }, expected: refusal("reply has no frame") },
  ]);
});

describe("resize", () => {
  runRows(readResizeResult, [
    { name: "a canonical resize replies with nothing", result: {}, expected: accepts({}) },
    {
      name: "a viewport resize echoes the grid it applied",
      result: { viewport: true, cols: 80, rows: 24 },
      expected: accepts({ isViewport: true, cols: 80, rows: 24 }),
    },
    {
      name: "a viewport resize missing an axis",
      result: { viewport: true, cols: 80 },
      expected: refusal("reply has no rows"),
    },
  ]);
});

describe("kill and alive", () => {
  runRows(readKillResult, [
    { name: "a seat that was killed", result: { killed: true }, expected: accepts({ isKilled: true }) },
    {
      name: "a seat that was already gone",
      result: { killed: false },
      expected: accepts({ isKilled: false }),
    },
  ]);
  runRows(readAliveResult, [
    { name: "a live seat", result: { alive: true }, expected: accepts({ isAlive: true }) },
    { name: "a dead seat", result: { alive: false }, expected: accepts({ isAlive: false }) },
  ]);
});

describe("attach_token_mint", () => {
  runRows(readAttachTokenMintResult, [
    {
      name: "a minted token and the principal it carries",
      result: {
        token: "b".repeat(TOKEN_LENGTH),
        principal: "attach:builder-a:m-1",
        seat: "builder-a",
        mintId: "m-1",
        expiresAtMs: 1_700_000_060_000,
      },
      expected: accepts({
        token: "b".repeat(TOKEN_LENGTH),
        principal: "attach:builder-a:m-1",
        seat: "builder-a",
        mintId: "m-1",
        expiresAtMs: 1_700_000_060_000,
      }),
    },
    {
      name: "a reply with no expiry",
      result: { token: "b", principal: "attach:builder-a:m-1", seat: "builder-a", mintId: "m-1" },
      expected: refusal("reply has no expiresAtMs"),
    },
  ]);
});

describe("quiesce", () => {
  runRows(readQuiesceResult, [
    {
      name: "a daemon that settled",
      result: { quiesced: true },
      expected: accepts({ isQuiesced: true, isForced: undefined }),
    },
    {
      name: "a daemon that gave up waiting on a wedged handler",
      result: { quiesced: true, forced: true },
      expected: accepts({ isQuiesced: true, isForced: true }),
    },
    { name: "a reply that does not say it quiesced", result: {}, expected: refusal("reply has no quiesced") },
  ]);
});
