import { expect, test } from "bun:test";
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

/** Every verb of the protocol's table that answers this principal with this verdict when its call names the seat. */
function verbsWith(principal: Principal, requested: SeatName | undefined, verdict: Verdict): string[] {
  const args = { seat: requested };
  return VERB_NAMES.filter((verb) => {
    const target = targetOf(verb, args);
    return verdictFor(principal, { verb, target }) === verdict;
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

const hostOnly = ["isolationReconcile", "isolationStatus", "spawnIsolated"];
const open = VERB_NAMES.filter((verb) => !hostOnly.includes(verb)).sort();

test("the host may call every core verb, roles and seats all but isolation, and an attach token only the listed ones on its own seat", () => {
  for (const target of targets) {
    const label = `on ${target ?? "no seat"}`;
    expect(verbsWith({ kind: "host" }, target, "allowed"), label).toEqual([...VERB_NAMES].sort());
    for (const principal of rolesAndSeats) {
      expect(verbsWith(principal, target, "allowed"), label).toEqual(open);
      expect(verbsWith(principal, target, "hostOnly"), label).toEqual(hostOnly);
    }
  }
  expect(verbsWith(attach, own, "allowed")).toEqual(interactive);
  expect(verbsWith(attach, own, "outsideAttachVerbs")).toEqual(outside);
  for (const target of [other, undefined]) {
    const label = `on ${target ?? "no seat"}`;
    expect(verbsWith(attach, target, "allowed"), label).toEqual([]);
    expect(verbsWith(attach, target, "attachOtherSeat"), label).toEqual(interactive);
    expect(verbsWith(attach, target, "outsideAttachVerbs"), label).toEqual(outside);
  }

  // The verbs the port shipped, by name: the protocol table's first lines.
  expect<readonly string[]>(matrix.map((row) => row.verb).sort()).toEqual(
    VERB_NAMES.slice(0, matrix.length).sort(),
  );
  for (const { verb, attachSelf, attachOther, attachNone } of matrix) {
    const verdicts = (principal: Principal): Verdict[] =>
      targets.map((target) => verdictFor(principal, { verb, target }));
    for (const principal of [{ kind: "host" } as const, ...rolesAndSeats]) {
      expect(verdicts(principal), JSON.stringify({ verb, principal })).toEqual([
        "allowed",
        "allowed",
        "allowed",
      ]);
    }
    expect(verdicts(attach), verb).toEqual([attachSelf, attachOther, attachNone]);
  }
});

test("only a reply or a stream about the resolved seat takes the call's spelling; another seat's reply and a refusal are unchanged, and so is a rename's new name", () => {
  const alias = { verb: "status", spelling: { seat: own, spelled: other } } as const;
  const reply = { kind: "reply", result: { seat: own, isAlive: true } } as const;
  expect(spelledAsCalled(reply, alias)).toEqual({ kind: "reply", result: { seat: other, isAlive: true } });
  expect(spelledAsCalled(reply, { verb: "status", spelling: undefined })).toEqual({
    kind: "reply",
    result: { seat: own, isAlive: true },
  });
  const unrelated = { kind: "reply", result: { seat: "reviewer" } } as const;
  expect(spelledAsCalled(unrelated, alias)).toEqual({ kind: "reply", result: { seat: "reviewer" } });

  // A renamed stream keeps its seat: only the label its frames carry is the caller's.
  const stream = { kind: "subscribeStream", seat: own, isExitDetailed: false } as const;
  expect(spelledAsCalled(stream, alias)).toEqual({ ...stream, label: other });
  const refused = { kind: "refused", failure: { code: "UNKNOWN_SEAT", reason: "unknown seat: x" } } as const;
  expect(spelledAsCalled(refused, alias)).toEqual(refused);

  // Renamed back to the name it was launched under, by its id: the seat is called that name now.
  const renamed = { kind: "reply", result: { seat: own, from: "reviewer", launchedAs: own } } as const;
  expect(spelledAsCalled(renamed, { ...alias, verb: "seatRename" })).toEqual(renamed);
});

test("target requirements, raw spelling and canonical name agree even for optional screen evidence", () => {
  expect(needsSeatTarget("write")).toBe(true);
  expect(needsSeatTarget("spawn")).toBe(false);
  for (const [verb, args, needed, raw, target] of [
    ["screenState", { provider: "codex", frame: "" }, false, "", undefined],
    ["screenState", { seat: "builder-a" }, true, "builder-a", own],
    ["screenState", { seat: "" }, true, "", undefined],
    ["screenState", { seat: "bad:seat" }, true, "bad:seat", undefined],
    ["kill", { seat: "builder-a" }, true, "builder-a", own],
    ["sendMessage", { seat: "builder-b", text: "hi" }, true, "builder-b", other],
    ["write", {}, true, "", undefined],
    ["write", { seat: "builder:a" }, true, "builder:a", undefined],
    // A proposed name is not an address: spawn must neither resolve nor rewrite it.
    ["spawn", { seat: "builder-a" }, false, "", undefined],
    ["status", {}, true, "", undefined],
    ["status", { seat: 7 }, true, "", undefined],
    ["status", undefined, true, "", undefined],
  ] as const) {
    const label = JSON.stringify({ verb, args });
    expect(needsSeatTarget(verb, args), label).toBe(needed);
    expect(seatTextOf(verb, args), label).toBe(raw);
    expect(targetOf(verb, args), label).toBe(target);
  }
});
