import { describe, expect, test } from "bun:test";
import { runRows as runArgumentRows } from "./_verb-argument-rows.ts";
import { accepts, refusal, runRows, without } from "./_verb-result-rows.ts";
import type { JsonObject } from "./json-value.types.ts";
import {
  DURABLE_INBOX_CAPABILITY,
  RESOLVE_SESSION_VERB,
  type ResolveSessionResult,
  resolveSessionJson,
} from "./verb-resolve-session.ts";
import { VERB_CAPABILITIES, VERB_TABLE } from "./verbs.ts";

/*
 * `resolveSession` on the wire (35-durable-turn-inbox.md section 8): a session reference with at least one field, and
 * a reply that is the seat and its socket, or a refusal by name that names the seat only for `no-inbox`.
 */

const DESKTOP = "local_0b9f3c2e-6a1d-4e2f-9c3b-7d8e9f0a1b2c";
const SESSION = "5f2c9a1e-8b3d-4c6f-a7e2-1d9b0c8f3a64";
const RESOLVED: JsonObject = {
  seat: "desk",
  name: "desk-renamed",
  run: 1_795_499_950_328,
  io: "pipe",
  inbox: "/root/inbox/desk.sock",
  desktopId: DESKTOP,
  sessionId: SESSION,
};
const RESOLVED_READ: ResolveSessionResult = {
  kind: "resolved",
  seat: "desk",
  name: "desk-renamed",
  run: 1_795_499_950_328,
  io: "pipe",
  inbox: "/root/inbox/desk.sock",
  desktopId: DESKTOP,
  sessionId: SESSION,
};

describe("resolveSession's arguments", () => {
  runArgumentRows(RESOLVE_SESSION_VERB.parseArguments, [
    { name: "a seat alone", args: { seat: "eli" }, expected: accepts({ seat: "eli" }) },
    { name: "a Desktop id alone", args: { desktopId: DESKTOP }, expected: accepts({ desktopId: DESKTOP }) },
    { name: "a session id alone", args: { sessionId: SESSION }, expected: accepts({ sessionId: SESSION }) },
    {
      name: "every field",
      args: { sessionId: SESSION, desktopId: DESKTOP, seat: "eli" },
      expected: accepts({ sessionId: SESSION, desktopId: DESKTOP, seat: "eli" }),
    },
    {
      name: "a field sent as null reads as not given",
      args: { seat: "eli", desktopId: null },
      expected: accepts({ seat: "eli" }),
    },
    { name: "no field", args: {}, expected: refusal("name a sessionId, a desktopId or a seat") },
    { name: "no arguments", args: undefined, expected: refusal("name a sessionId, a desktopId or a seat") },
    {
      name: "a field that is not text",
      args: { seat: 4 },
      expected: refusal("sessionId, desktopId and seat must each be a string when given"),
    },
    {
      name: "a Desktop id in another shape",
      args: { desktopId: "0b9f3c2e-6a1d-4e2f-9c3b-7d8e9f0a1b2c" },
      expected: refusal("desktopId must be a Claude Desktop session id: local_ and a lowercase uuid"),
    },
    {
      name: "a session id that is a path",
      args: { sessionId: "../x" },
      expected: refusal("sessionId must be a plain session file name"),
    },
  ]);
});

describe("resolveSession's reply", () => {
  runRows(RESOLVE_SESSION_VERB.readResult, [
    { name: "a seat with its socket and both sessions", result: RESOLVED, expected: accepts(RESOLVED_READ) },
    {
      name: "a seat whose sessions seatd does not know",
      result: without(without(RESOLVED, "desktopId"), "sessionId"),
      expected: accepts({ ...RESOLVED_READ, desktopId: undefined, sessionId: undefined }),
    },
    {
      name: "a way of taking input a newer daemon added",
      result: { ...RESOLVED, io: "socket" },
      expected: accepts({ ...RESOLVED_READ, io: "unknown" }),
    },
    {
      name: "a refusal with no seat",
      result: { refused: "session-not-held" },
      expected: accepts({ kind: "refused", reason: "session-not-held", detail: undefined, seat: undefined }),
    },
    {
      name: "no-inbox, naming the seat and why",
      result: { refused: "no-inbox", detail: "shell-seat", seat: "sh", name: "sh", run: 5, io: "pty" },
      expected: accepts({
        kind: "refused",
        reason: "no-inbox",
        detail: "shell-seat",
        seat: { seat: "sh", name: "sh", run: 5, io: "pty" },
      }),
    },
    {
      name: "a refusal a newer daemon added, read as unknown",
      result: { refused: "seat-asleep" },
      expected: accepts({ kind: "refused", reason: "unknown", detail: undefined, seat: undefined }),
    },
    {
      name: "a seat with no socket and no refusal",
      result: without(RESOLVED, "inbox"),
      expected: refusal("reply has no inbox"),
    },
    { name: "a seat with no run", result: without(RESOLVED, "run"), expected: refusal("reply has no run") },
  ]);

  test("what the daemon writes reads back as it was", () => {
    const refusalRead: ResolveSessionResult = {
      kind: "refused",
      reason: "no-inbox",
      detail: "no-pipe-inbox",
      seat: { seat: "desk", name: "desk", run: 9, io: "pipe" },
    };
    for (const result of [RESOLVED_READ, refusalRead]) {
      expect(RESOLVE_SESSION_VERB.readResult(resolveSessionJson(result))).toEqual({
        ok: true,
        value: result,
      });
    }
    expect(resolveSessionJson({ ...RESOLVED_READ, sessionId: undefined })).toEqual(
      without(RESOLVED, "sessionId"),
    );
  });
});

describe("durable-inbox in the hello", () => {
  test("it comes after every capability listed before it, and both verbs are behind it", () => {
    expect(VERB_CAPABILITIES.indexOf(DURABLE_INBOX_CAPABILITY)).toBe(
      VERB_CAPABILITIES.indexOf("harness-profiles-check") + 1,
    );
    expect(VERB_TABLE.resolveSession.capability).toBe(DURABLE_INBOX_CAPABILITY);
    expect(VERB_TABLE.inboxStatus.capability).toBe(DURABLE_INBOX_CAPABILITY);
  });
});
