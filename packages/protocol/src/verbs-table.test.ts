import { describe, expect, test } from "bun:test";
import { helloCapabilities, PORT_CAPABILITIES } from "./capabilities.ts";
import {
  isVerbName,
  VERB_ADDED_CAPABILITIES,
  VERB_CAPABILITIES,
  VERB_NAMES,
  VERB_TABLE,
  verbSpecOf,
} from "./verbs.ts";

/**
 * The verbs the port shipped, with their classes, in the table's order. A later verb is appended after
 * them, and its own file's test pins its facts, so these rows stay as they are.
 */
const expectedClasses: ReadonlyMap<string, string> = new Map([
  ["spawn", "reserved"],
  ["write", "ordinary"],
  ["submit", "ordinary"],
  ["readScreen", "ordinary"],
  ["resize", "selfOnly"],
  ["signal", "selfOnly"],
  ["kill", "selfOnly"],
  ["attach", "selfOnly"],
  ["subscribe", "selfOnly"],
  ["list", "reserved"],
  ["alive", "anyPrincipalAnyTarget"],
  ["quiesce", "reserved"],
  ["whoami", "anyPrincipalSelf"],
  ["attach_token_mint", "reserved"],
  ["declare", "reserved"],
  ["undeclare", "reserved"],
  ["start", "reserved"],
  ["stop", "reserved"],
  ["resume", "reserved"],
  ["restart", "reserved"],
  ["recover", "reserved"],
  ["sendMessage", "reserved"],
  ["deliveryStatus", "reserved"],
  ["status", "ordinary"],
  ["identify", "reserved"],
]);

/** The shipped verbs, as the table holds them: its first lines. */
const shipped = VERB_NAMES.slice(0, expectedClasses.size);

describe("the order of the table", () => {
  test("the verb names are the legacy registry's, in its order, with the port's additions after", () => {
    expect<unknown>(shipped).toEqual([...expectedClasses.keys()]);
  });

  test("the verbs that shipped before the fleet verbs come first, in their order", () => {
    expect<unknown>(VERB_NAMES.slice(0, VERB_NAMES.indexOf("declare"))).toEqual([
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
    ]);
  });

  test("the fleet verbs follow in the order the fleet commands document gives, then identify", () => {
    expect<unknown>(shipped.slice(shipped.indexOf("declare"))).toEqual([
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
    ]);
  });
});

describe("the authorization classes of the table", () => {
  test("a seat never drives lifecycle or messaging, never asks who a token is, and only status is open to it", () => {
    const fleet = shipped.slice(shipped.indexOf("declare"));
    expect<unknown>(fleet.filter((verb) => verbSpecOf(verb).verbClass !== "reserved")).toEqual(["status"]);
  });

  test("each verb carries the authorization class the legacy registry gives it", () => {
    for (const verb of shipped) {
      expect<unknown>(verbSpecOf(verb).verbClass).toBe(expectedClasses.get(verb));
    }
  });
});

describe("the seat each verb addresses", () => {
  test("a verb that addresses a seat names it in its seat argument, and spawn names the seat it makes", () => {
    expect<unknown>(shipped.filter((verb) => verbSpecOf(verb).targetArgument === undefined)).toEqual([
      "spawn",
      "list",
      "quiesce",
      "whoami",
      "recover",
      "deliveryStatus",
      "identify",
    ]);
    for (const verb of VERB_NAMES) {
      expect<unknown>([undefined, "seat"]).toContain(verbSpecOf(verb).targetArgument);
    }
  });
});

describe("the verbs the table names", () => {
  test("a verb name is recognized only when it is in the table", () => {
    for (const verb of VERB_NAMES) {
      expect(isVerbName(verb)).toBe(true);
    }
    // The legacy's three handler-less verbs left the table (17-evaluation-layer.md section 5).
    for (const verb of [
      "hello",
      "detach",
      "Write",
      "reward_write",
      "",
      "snapshot",
      "restore",
      "reward-write",
      // The two verbs that left seatd with claims, which the core table does not name (section 6.1).
      "claim",
      "closeClaimWindow",
    ]) {
      expect(isVerbName(verb)).toBe(false);
    }
  });

  test("every verb carries a parser", () => {
    for (const verb of VERB_NAMES) {
      expect(typeof verbSpecOf(verb).parseArguments).toBe("function");
    }
  });
});

describe("the capability each verb is offered behind", () => {
  test("protocol 1's verbs need none, and each fleet verb and identify name the capability a client checks", () => {
    const behind = shipped
      .filter((verb) => verbSpecOf(verb).capability !== undefined)
      .map((verb) => [verb, verbSpecOf(verb).capability]);
    expect<unknown>(behind).toEqual([
      ["declare", "seat-lifecycle"],
      ["undeclare", "seat-lifecycle"],
      ["start", "seat-lifecycle"],
      ["stop", "seat-lifecycle"],
      ["resume", "seat-lifecycle"],
      ["restart", "seat-lifecycle"],
      ["recover", "seat-lifecycle"],
      ["sendMessage", "seat-messaging"],
      ["deliveryStatus", "seat-messaging"],
      ["status", "seat-status"],
      ["identify", "token-identify"],
    ]);
  });

  test("the port's list already names every capability the shipped verbs are behind", () => {
    const behindShipped = [...new Set(shipped.flatMap((verb) => verbSpecOf(verb).capability ?? []))];
    expect<unknown>(behindShipped).toEqual([
      "seat-lifecycle",
      "seat-messaging",
      "seat-status",
      "token-identify",
    ]);
    expect<unknown>(VERB_CAPABILITIES.slice(0, behindShipped.length)).toEqual(behindShipped);
    expect<unknown>(PORT_CAPABILITIES).toEqual(expect.arrayContaining(behindShipped));
  });
});

describe("the capabilities the table adds to the hello (19-contracts.md section 3.1)", () => {
  const places = VERB_ADDED_CAPABILITIES.map((added) => added.place);

  test("each takes the next place after the port's list, one each, with none left out", () => {
    expect(places).toEqual(places.map((_, index) => PORT_CAPABILITIES.length + 1 + index));
  });

  test("each is new: the port's list does not name it, and no other verb adds it", () => {
    const names = VERB_ADDED_CAPABILITIES.map((added) => added.capability);
    expect(names.filter((name) => PORT_CAPABILITIES.includes(name))).toEqual([]);
    expect(new Set(names).size).toBe(names.length);
  });

  test("a verb is offered behind a capability the port's list names or the table adds", () => {
    const unplaced = VERB_NAMES.filter((verb) => {
      const { capability } = VERB_TABLE[verb];
      return (
        capability !== undefined &&
        !PORT_CAPABILITIES.includes(capability) &&
        !VERB_ADDED_CAPABILITIES.some((added) => added.capability === capability)
      );
    });
    expect(unplaced).toEqual([]);
  });

  test("the hello lists the port's list, then each added capability in its place, so it grows only at its end", () => {
    expect<unknown>(helloCapabilities(VERB_CAPABILITIES)).toEqual([
      ...PORT_CAPABILITIES,
      ...VERB_ADDED_CAPABILITIES.map((added) => added.capability),
    ]);
  });
});
