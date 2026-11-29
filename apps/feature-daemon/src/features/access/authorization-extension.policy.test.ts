import { describe, expect, test } from "bun:test";
import {
  attach,
  other,
  own,
  roleOf,
  seat,
  targets,
  unrestricted,
  verdictOf,
} from "./_authorization-fixtures.ts";
import { authorizeExtension } from "./authorization.policy.ts";
import type { VerbClass } from "./authorization.types.ts";

/** A test extension's verbs, one of each class an extension declares. */
const extensionVerbs: readonly { readonly verb: string; readonly verbClass: VerbClass }[] = [
  { verb: "note", verbClass: "ordinary" },
  { verb: "seal", verbClass: "selfOnly" },
  { verb: "audit", verbClass: "reserved" },
];

describe("an extension's verb, whatever class its extension declares", () => {
  for (const { verb, verbClass } of extensionVerbs) {
    test(`${verb}, ${verbClass}`, () => {
      // The host, a role and a seat may call it, on the seat's own seat, on another and on none.
      for (const principal of unrestricted) {
        for (const target of targets) {
          expect(verdictOf(authorizeExtension({ principal, verb, verbClass, target }))).toBe("allowed");
        }
      }
      // An attach principal is refused it, even on its own seat.
      for (const target of targets) {
        expect(verdictOf(authorizeExtension({ principal: attach, verb, verbClass, target }))).toBe(
          "outsideAttachVerbs",
        );
      }
    });
  }
});

describe("an extension's verb is refused or allowed with a core verb's reasons", () => {
  test("an attach principal is refused an extension's verb even when it names one of its own four", () => {
    expect(
      authorizeExtension({ principal: attach, verb: "write", verbClass: "ordinary", target: own }),
    ).toEqual({
      kind: "denied",
      denial: "outsideAttachVerbs",
      reason: "attach: principal is seat-scoped interactive — write is outside its verb set",
    });
  });

  test("the reasons are a core verb's", () => {
    expect(
      authorizeExtension({ principal: seat, verb: "note", verbClass: "ordinary", target: other }),
    ).toEqual({ kind: "allowed", reason: "seat:builder-a principal is unrestricted" });
    expect(
      authorizeExtension({
        principal: roleOf("gym"),
        verb: "seal",
        verbClass: "selfOnly",
        target: undefined,
      }),
    ).toEqual({ kind: "allowed", reason: "gym principal is unrestricted" });
  });
});
