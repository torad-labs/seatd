import { describe, expect, test } from "bun:test";
import { accepts, refusal, requiredFieldViolations, without } from "./_verb-result-rows.ts";
import type { JsonObject } from "./json-value.types.ts";
import {
  RESOLVE_SESSION_VERB,
  type ResolveSessionResult,
  resolveSessionJson,
} from "./verb-resolve-session.ts";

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
  test("all nonempty combinations of session references are kept; nulls are absent", () => {
    const read = RESOLVE_SESSION_VERB.parseArguments;
    const reference = { sessionId: SESSION, desktopId: DESKTOP, seat: "eli" };
    const keys = Object.keys(reference);
    const combinations = 2 ** keys.length;
    for (let mask = 1; mask < combinations; mask += 1) {
      const sent = Object.entries(reference).filter((_, index) => Math.floor(mask / 2 ** index) % 2 === 1);
      const expected = Object.fromEntries(sent);
      const padded = { sessionId: null, desktopId: null, seat: null, ...expected };
      expect<unknown>(read(padded), String(mask)).toEqual(accepts(expected));
    }
    expect<unknown>(read(undefined)).toEqual(refusal("name a sessionId, a desktopId or a seat"));
  });
  test("a valid seat cannot mask a malformed second reference", () => {
    const read = RESOLVE_SESSION_VERB.parseArguments;
    const valid = { seat: "eli", sessionId: SESSION, desktopId: DESKTOP };
    for (const key of Object.keys(valid)) {
      expect<unknown>(read({ ...valid, [key]: 4 }), key).toEqual(
        refusal("sessionId, desktopId and seat must each be a string when given"),
      );
    }
    expect<unknown>(read({ ...valid, desktopId: DESKTOP.slice("local_".length) })).toEqual(
      refusal("desktopId must be a Claude Desktop session id: local_ and a lowercase uuid"),
    );
    expect<unknown>(read({ ...valid, sessionId: "../x" })).toEqual(
      refusal("sessionId must be a plain session file name"),
    );
  });
});

describe("resolveSession's reply", () => {
  test("resolution requires the seat, generation and inbox but not either session id", () => {
    const read = RESOLVE_SESSION_VERB.readResult;
    const bare = without(without(RESOLVED, "desktopId"), "sessionId");
    expect(requiredFieldViolations(read, bare, { enumerated: ["io"] })).toEqual([]);
    expect<unknown>(read(bare)).toEqual(
      accepts({ ...RESOLVED_READ, desktopId: undefined, sessionId: undefined }),
    );
    expect<unknown>(read(RESOLVED)).toEqual(accepts(RESOLVED_READ));
  });
  test("only the unknown part of a newer reply falls back", () => {
    const read = RESOLVE_SESSION_VERB.readResult;
    expect<unknown>(read({ ...RESOLVED, io: "socket" })).toEqual(
      accepts({ ...RESOLVED_READ, io: "unknown" }),
    );
    expect<unknown>(read({ refused: "seat-asleep" })).toEqual(
      accepts({ kind: "refused", reason: "unknown", detail: undefined, seat: undefined }),
    );
  });

  test("the wire flattens a refused seat and omits absent session ids", () => {
    const refusalRead: ResolveSessionResult = {
      kind: "refused",
      reason: "no-inbox",
      detail: "no-pipe-inbox",
      seat: { seat: "desk", name: "desk", run: 9, io: "pipe" },
    };
    expect(resolveSessionJson(refusalRead)).toEqual({
      refused: "no-inbox",
      detail: "no-pipe-inbox",
      seat: "desk",
      name: "desk",
      run: 9,
      io: "pipe",
    });
    const shell: ResolveSessionResult = {
      kind: "refused",
      reason: "no-inbox",
      detail: "shell-seat",
      seat: { seat: "sh", name: "sh", run: 5, io: "pty" },
    };
    for (const response of [shell, refusalRead]) {
      expect<unknown>(RESOLVE_SESSION_VERB.readResult(resolveSessionJson(response))).toEqual(
        accepts(response),
      );
    }
    expect(resolveSessionJson({ ...RESOLVED_READ, sessionId: undefined })).toEqual(
      without(RESOLVED, "sessionId"),
    );
  });
});
