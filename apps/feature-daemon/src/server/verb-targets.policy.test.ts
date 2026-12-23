import { describe, expect, test } from "bun:test";
import type { VerbName } from "@seatd/protocol/verb-set.types";
import { VERB_NAMES } from "@seatd/protocol/verbs";
import {
  attach,
  other,
  own,
  roleOf,
  seat,
  targets,
  type Verdict,
  verdictOf,
} from "#features/access/_authorization-fixtures.ts";
import { authorize } from "#features/access/authorization.policy.ts";
import type { Principal } from "#kernel/principal.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { spelledAsCalled } from "./target-spelling.policy.ts";
import { coreAuthorizationOf, needsSeatTarget, seatTextOf, targetOf } from "./verb-targets.policy.ts";

const rolesAndSeats: readonly Principal[] = [roleOf("gym"), roleOf("orchestrator"), seat];

/**
 * Every core verb the port shipped, plus the fleet verbs and `identify`, judged by authorization with each
 * verb's access from the protocol's table. The host, a role and a seat are allowed every one of them,
 * on the seat's own seat, on another and on none, so a row holds only the attach principal's
 * verdicts: on its own seat, on another seat, on no target.
 */
interface MatrixRow {
  readonly verb: VerbName;
  readonly attachSelf: Verdict;
  readonly attachOther: Verdict;
  readonly attachNone: Verdict;
}

function verdictFor(
  principal: Principal,
  call: Pick<MatrixRow, "verb"> & { target: SeatName | undefined },
): Verdict {
  return verdictOf(authorize(coreAuthorizationOf({ principal, verb: call.verb, target: call.target })));
}

/** A verb outside the attach principal's set, which it is refused whatever the target. */
const outsideAttachSet = (verb: VerbName): MatrixRow => ({
  verb,
  attachSelf: "outsideAttachVerbs",
  attachOther: "outsideAttachVerbs",
  attachNone: "outsideAttachVerbs",
});

/** One of the attach principal's own verbs: allowed on its own seat and nowhere else. */
const attachVerb = (verb: VerbName): MatrixRow => ({
  verb,
  attachSelf: "allowed",
  attachOther: "attachOtherSeat",
  attachNone: "attachOtherSeat",
});

const matrix: readonly MatrixRow[] = [
  outsideAttachSet("spawn"),
  attachVerb("write"),
  outsideAttachSet("submit"),
  attachVerb("readScreen"),
  attachVerb("resize"),
  ...(["signal", "kill", "subscribe"] as const).map(outsideAttachSet),
  attachVerb("attach"),
  outsideAttachSet("list"),
  outsideAttachSet("alive"),
  outsideAttachSet("quiesce"),
  outsideAttachSet("whoami"),
  outsideAttachSet("attach_token_mint"),
  // The fleet verbs (15-fleet-commands.md §3.2): the lifecycle and messaging verbs and `status`.
  ...(
    [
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
    ] as const
  ).map(outsideAttachSet),
  // Which seat a token names.
  outsideAttachSet("identify"),
];

describe("authorization over every core verb and principal, by the protocol table's access", () => {
  for (const row of matrix) {
    test(`${row.verb}`, () => {
      const { verb } = row;
      for (const principal of [{ kind: "host" } as const, ...rolesAndSeats]) {
        for (const target of targets) {
          expect(verdictFor(principal, { verb, target })).toBe("allowed");
        }
      }
      expect(verdictFor(attach, { verb, target: own })).toBe(row.attachSelf);
      expect(verdictFor(attach, { verb, target: other })).toBe(row.attachOther);
      expect(verdictFor(attach, { verb, target: undefined })).toBe(row.attachNone);
    });
  }

  test("the matrix names every verb the port shipped, the protocol table's first lines", () => {
    expect<readonly string[]>(matrix.map((row) => row.verb).sort()).toEqual(
      VERB_NAMES.slice(0, matrix.length).sort(),
    );
  });
});

function verbsWith(principal: Principal, requested: SeatName | undefined, verdict: Verdict): string[] {
  const args = { seat: requested };
  return VERB_NAMES.filter((verb) => {
    const target = targetOf(verb, args);
    return verdictOf(authorize(coreAuthorizationOf({ principal, verb, target }))) === verdict;
  }).sort();
}

// New core verbs must not silently expand what an attach token grants.
const interactive = [
  "activityHistory",
  "attach",
  "readScreen",
  "resize",
  "result",
  "watch",
  "watchResize",
  "write",
];

const outside = VERB_NAMES.filter((verb) => !interactive.includes(verb)).sort();

test("an attach token grants only the listed verbs on its own seat", () => {
  expect(verbsWith(attach, own, "allowed")).toEqual(interactive);
  expect(verbsWith(attach, own, "outsideAttachVerbs")).toEqual(outside);
  for (const target of [other, undefined]) {
    expect(verbsWith(attach, target, "allowed")).toEqual([]);
    expect(verbsWith(attach, target, "attachOtherSeat")).toEqual(interactive);
    expect(verbsWith(attach, target, "outsideAttachVerbs")).toEqual(outside);
  }
});

test("only the host has access to isolation verbs; roles and seats may use every other core verb", () => {
  const all = [...VERB_NAMES].sort();
  const hostOnly = ["isolationReconcile", "isolationStatus", "spawnIsolated"];
  const open = all.filter((verb) => !hostOnly.includes(verb));
  for (const target of targets) {
    expect(verbsWith({ kind: "host" }, target, "allowed")).toEqual(all);
    for (const principal of rolesAndSeats) {
      expect(verbsWith(principal, target, "allowed")).toEqual(open);
      expect(verbsWith(principal, target, "hostOnly")).toEqual(hostOnly);
    }
  }
});

describe("the seat a core verb addresses", () => {
  test("screenState permits supplied evidence but validates any present seat target", () => {
    expect(needsSeatTarget("screenState", { provider: "codex", frame: "" })).toBe(false);
    expect(needsSeatTarget("screenState", { seat: "builder-a" })).toBe(true);
    expect(needsSeatTarget("screenState", { seat: "" })).toBe(true);
    expect(targetOf("screenState", { seat: "builder-a" })).toBe(own);
    expect(targetOf("screenState", { seat: "bad:seat" })).toBeUndefined();
    expect(needsSeatTarget("write", {})).toBe(true);
    expect(needsSeatTarget("status", {})).toBe(true);
  });

  test("only a reply about the resolved seat takes the target spelling from the call", () => {
    const reply = { kind: "reply", result: { seat: own, isAlive: true } } as const;
    const alias = { seat: own, spelled: other };
    expect(spelledAsCalled(reply, alias)).toEqual({
      kind: "reply",
      result: { seat: other, isAlive: true },
    });
    expect(spelledAsCalled(reply, undefined)).toEqual({
      kind: "reply",
      result: { seat: own, isAlive: true },
    });
    const unrelated = { kind: "reply", result: { seat: "reviewer" } } as const;
    expect(spelledAsCalled(unrelated, alias)).toEqual({ kind: "reply", result: { seat: "reviewer" } });
  });

  test("a renamed stream keeps its seat but uses the caller's label; refusals are unchanged", () => {
    const alias = { seat: own, spelled: other };
    const stream = { kind: "subscribeStream", seat: own, isExitDetailed: false } as const;
    expect(spelledAsCalled(stream, alias)).toEqual({ ...stream, label: other });
    const refused = {
      kind: "refused",
      failure: { code: "UNKNOWN_SEAT", reason: "unknown seat: x" },
    } as const;
    expect(spelledAsCalled(refused, alias)).toEqual(refused);
  });

  test("distinguishes canonical targets, malformed target spellings and a proposed spawn name", () => {
    expect(targetOf("kill", { seat: "builder-a" })).toBe(own);
    expect(targetOf("sendMessage", { seat: "builder-b", text: "hi" })).toBe(other);
    expect(targetOf("write", { seat: "builder:a" })).toBeUndefined();
    expect(seatTextOf("write", { seat: "builder:a" })).toBe("builder:a");
    expect(needsSeatTarget("write")).toBe(true);
    expect(targetOf("status", {})).toBeUndefined();
    expect(seatTextOf("status", { seat: 7 })).toBe("");
    expect(seatTextOf("status", undefined)).toBe("");

    // A proposed name is not an address: spawn must neither resolve nor rewrite it.
    expect(needsSeatTarget("spawn")).toBe(false);
    expect(targetOf("spawn", { seat: "builder-a" })).toBeUndefined();
    expect(seatTextOf("spawn", { seat: "builder-a" })).toBe("");
  });
});
