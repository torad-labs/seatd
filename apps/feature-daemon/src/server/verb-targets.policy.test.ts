import { describe, expect, test } from "bun:test";
import type { VerbName } from "@seatd/protocol/verb-set.types";
import { VERB_NAMES, verbSpecOf } from "@seatd/protocol/verbs";
import { authorize } from "#features/access/authorization.policy.ts";
import type { AuthorizationDecision, Denial } from "#features/access/authorization.types.ts";
import { type Principal, parseRoleName } from "#kernel/principal.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { coreAuthorizationOf, needsSeatTarget, seatTextOf, targetOf } from "./verb-targets.policy.ts";

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`test seat name ${raw} is not canonical`);
  }
  return parsed.value;
}

function roleOf(raw: string): Principal {
  const parsed = parseRoleName(raw);
  if (!parsed.ok) {
    throw new Error(`test role name ${raw} is not valid`);
  }
  return { kind: "role", role: parsed.value };
}

type Verdict = "allowed" | Denial;

/**
 * Every core verb the port shipped, plus the fleet verbs and `identify`, judged by access with each
 * verb's class from the protocol's table. The host, a role and a seat are allowed every one of them,
 * on the seat's own seat, on another and on none, so a row holds only the attach principal's
 * verdicts: on its own seat, on another seat, on no target.
 */
interface MatrixRow {
  readonly verb: VerbName;
  readonly attachSelf: Verdict;
  readonly attachOther: Verdict;
  readonly attachNone: Verdict;
}

const own = seatNamed("builder-a");
const other = seatNamed("builder-b");
const attach: Principal = { kind: "attach", seat: own, mintId: "0000000000000001" };
const unrestricted: readonly Principal[] = [
  { kind: "host" },
  roleOf("gym"),
  roleOf("orchestrator"),
  { kind: "seat", seat: own },
];
const targets: readonly (SeatName | undefined)[] = [own, other, undefined];

function verdictOf(decision: AuthorizationDecision): Verdict {
  if (decision.kind === "allowed") {
    return "allowed";
  }
  return decision.denial;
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

describe("authorization over every core verb and principal, by the protocol table's class", () => {
  for (const row of matrix) {
    test(`${row.verb}`, () => {
      const { verb } = row;
      for (const principal of unrestricted) {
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

  test("every verb in the table, a later one too, has a class the matrix judges", () => {
    const judged = new Set(matrix.map((row) => verbSpecOf(row.verb).verbClass));
    for (const verb of VERB_NAMES) {
      expect(judged).toContain(verbSpecOf(verb).verbClass);
    }
  });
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
    expect(verdictFor(attach, { verb: "screenState", target: own })).toBe("outsideAttachVerbs");
    expect(verdictFor(attach, { verb: "screenState", target: other })).toBe("outsideAttachVerbs");
    expect(verdictFor(attach, { verb: "screenState", target: undefined })).toBe("outsideAttachVerbs");
  });

  test("is the canonical seat its target argument names, raw or parsed", () => {
    expect(targetOf("kill", { seat: "builder-a" })).toBe(own);
    expect(targetOf("sendMessage", { seat: "builder-b", text: "hi" })).toBe(other);
  });

  test("is none for a seat text that is not a canonical name, which the dispatch refuses", () => {
    expect(targetOf("write", { seat: "builder:a" })).toBeUndefined();
    expect(seatTextOf("write", { seat: "builder:a" })).toBe("builder:a");
    expect(needsSeatTarget("write")).toBe(true);
  });

  test("is none for a verb that addresses no seat, even when an argument is called seat", () => {
    expect(needsSeatTarget("spawn")).toBe(false);
    expect(targetOf("spawn", { seat: "builder-a" })).toBeUndefined();
    expect(seatTextOf("spawn", { seat: "builder-a" })).toBe("");
  });

  test("is none when the target argument is absent or not text", () => {
    expect(targetOf("status", {})).toBeUndefined();
    expect(seatTextOf("status", { seat: 7 })).toBe("");
    expect(seatTextOf("status", undefined)).toBe("");
  });
});
