import { describe, expect, test } from "bun:test";
import { guardFrame } from "./frame-guard.ts";

/** The verb set the guard admits, written out so this test pins it rather than echoing the table. */
const EVERY_VERB: readonly string[] = [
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

describe("a frame that passes the guard", () => {
  test("a verb frame comes back as its verb and its args", () => {
    expect(guardFrame({ verb: "write", args: { seat: "builder-a" } })).toEqual({
      ok: true,
      value: { kind: "verb", verb: "write", args: { seat: "builder-a" } },
    });
  });

  test("a verb frame with no args comes back without any", () => {
    expect(guardFrame({ verb: "whoami" })).toEqual({ ok: true, value: { kind: "verb", verb: "whoami" } });
  });

  test("a reply comes back whole and unshaped", () => {
    const frame = { ok: true, result: { authenticated: true } };
    expect(guardFrame(frame)).toEqual({ ok: true, value: { kind: "response", payload: frame } });
  });
});

describe("the verbs the guard admits", () => {
  test("every verb in the set is admitted", () => {
    for (const verb of EVERY_VERB) {
      expect<unknown>(guardFrame({ verb })).toEqual({ ok: true, value: { kind: "verb", verb } });
    }
  });

  test("no verb outside the set is admitted", () => {
    // The legacy's three handler-less verbs left the table (17-evaluation-layer.md section 5).
    const outside = [
      "hello",
      "detach",
      "spawn2",
      "reward_write",
      "closeclaimwindow",
      "",
      "snapshot",
      "restore",
      "reward-write",
      // The two verbs that left seatd with claims are unknown verbs (17-evaluation-layer.md section 6.1).
      "claim",
      "closeClaimWindow",
    ];
    for (const verb of outside) {
      expect(guardFrame({ verb })).toEqual({ ok: false, error: "unknownVerb" });
    }
  });

  test("a daemon that runs an extension admits the extension's verbs beside the core's, and nothing else", () => {
    const isRegistered = (verb: string): boolean => EVERY_VERB.includes(verb) || verb === "note";
    expect<unknown>(guardFrame({ verb: "note", args: { text: "hi" } }, isRegistered)).toEqual({
      ok: true,
      value: { kind: "verb", verb: "note", args: { text: "hi" } },
    });
    expect<unknown>(guardFrame({ verb: "write" }, isRegistered)).toEqual({
      ok: true,
      value: { kind: "verb", verb: "write" },
    });
    expect(guardFrame({ verb: "audit" }, isRegistered)).toEqual({
      ok: false,
      error: "unknownVerb",
    });
  });

  test("an extension's verb passes the same schema checks as a core verb's", () => {
    const isRegistered = (verb: string): boolean => verb === "note";
    expect(guardFrame({ verb: "note", args: [] }, isRegistered)).toEqual({
      ok: false,
      error: "argsNotAnObject",
    });
    expect(guardFrame({ verb: "note", args: { argv: ["sh"] } }, isRegistered)).toEqual({
      ok: true,
      value: { kind: "verb", verb: "note", args: { argv: ["sh"] } },
    });
  });
});
