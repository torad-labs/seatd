import { describe, expect, test } from "bun:test";
import {
  attach,
  type MatrixRow,
  other,
  own,
  targets,
  unrestricted,
  verdictOf,
} from "./_authorization-fixtures.ts";
import { authorize } from "./authorization.policy.ts";
import type { VerbClass } from "./authorization.types.ts";

/** A core verb of a class, and the attach principal's verdict on each target. */
type ClassRow = MatrixRow & { readonly verbClass: VerbClass };

/** A verb outside the attach principal's set, which it is refused whatever the target. */
function outsideAttachSet(verb: string, verbClass: VerbClass): ClassRow {
  return {
    verb,
    verbClass,
    attachSelf: "outsideAttachVerbs",
    attachOther: "outsideAttachVerbs",
    attachNone: "outsideAttachVerbs",
  };
}

/**
 * Each class, judged for a verb outside the attach principal's set, and the attach principal's own
 * verbs, which it may call on its own seat whatever their class.
 */
const matrix: readonly ClassRow[] = [
  outsideAttachSet("spawn", "reserved"),
  outsideAttachSet("submit", "ordinary"),
  outsideAttachSet("kill", "selfOnly"),
  outsideAttachSet("alive", "anyPrincipalAnyTarget"),
  outsideAttachSet("whoami", "anyPrincipalSelf"),
  ...(["write", "readScreen"] as const).map(
    (verb): ClassRow => ({
      verb,
      verbClass: "ordinary",
      attachSelf: "allowed",
      attachOther: "attachOtherSeat",
      attachNone: "attachOtherSeat",
    }),
  ),
  ...(["resize", "attach", "watch", "watchResize"] as const).map(
    (verb): ClassRow => ({
      verb,
      verbClass: "selfOnly",
      attachSelf: "allowed",
      attachOther: "attachOtherSeat",
      attachNone: "attachOtherSeat",
    }),
  ),
];

describe("authorization over every class and principal", () => {
  for (const row of matrix) {
    test(`${row.verb}, ${row.verbClass}`, () => {
      const { verb, verbClass } = row;
      // The host, a role and a seat may call every verb, on the seat's own seat, on another and on none.
      for (const principal of unrestricted) {
        for (const target of targets) {
          expect(verdictOf(authorize({ principal, verb, verbClass, target }))).toBe("allowed");
        }
      }
      expect(verdictOf(authorize({ principal: attach, verb, verbClass, target: own }))).toBe(row.attachSelf);
      expect(verdictOf(authorize({ principal: attach, verb, verbClass, target: other }))).toBe(
        row.attachOther,
      );
      expect(verdictOf(authorize({ principal: attach, verb, verbClass, target: undefined }))).toBe(
        row.attachNone,
      );
    });
  }

  test("the matrix judges every class", () => {
    expect(new Set(matrix.map((row) => row.verbClass))).toEqual(
      new Set<VerbClass>(["ordinary", "selfOnly", "reserved", "anyPrincipalAnyTarget", "anyPrincipalSelf"]),
    );
  });
});

describe("the attach principal's verb set", () => {
  test("adds only read-only watch verbs to its existing seat-scoped interactive verbs", () => {
    const callable = [
      "spawn",
      "write",
      "submit",
      "readScreen",
      "resize",
      "signal",
      "kill",
      "attach",
      "watch",
      "watchResize",
    ].filter(
      (verb) => authorize({ principal: attach, verb, verbClass: "ordinary", target: own }).kind === "allowed",
    );
    expect(callable).toEqual(["write", "readScreen", "resize", "attach", "watch", "watchResize"]);
  });
});
