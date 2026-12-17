import { describe, expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { Principal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { precheckVerb } from "#server/dispatch.service.ts";
import type { ExtensionCall, ExtensionVerb, VerbExtension } from "#server/verb-extension.port.ts";
import { asBuilder, attached, gym, harness, refusalOf, replyOf } from "./_dispatch-world.ts";

/**
 * A running extension with one verb, `ledger`, open to the host alone. It names no seat, refuses `{ bad: true }` as
 * MALFORMED, and records each run in `effects`, so a refusal shows that nothing ran.
 */
function hostOnlyExtension(effects: string[]): VerbExtension {
  const run = (caller: Principal): Result<JsonObject, WireFailure> => {
    effects.push(caller.kind);
    return ok({ by: caller.kind });
  };
  const ledger: ExtensionVerb = {
    access: { callers: "hostOnly", attach: "never" },
    targetOf: (): undefined => undefined,
    parse: (args: JsonObject | undefined): Result<ExtensionCall, string> => {
      if (args?.bad === true) {
        return err("ledger takes no bad argument");
      }
      return ok({ run });
    },
  };
  return { capabilities: [], verbs: new Map([["ledger", ledger]]) };
}

const ARGUMENT_VARIANTS: readonly (JsonObject | undefined)[] = [{ text: "x" }, { bad: true }, undefined];

const HOST_ONLY: WireFailure = { code: "PRINCIPAL_DENIED", reason: "ledger is open to the local host only" };
const OUTSIDE_ATTACH: WireFailure = {
  code: "PRINCIPAL_DENIED",
  reason: "attach: principal is seat-scoped interactive — ledger is outside its verb set",
};

describe("an extension's verb open to the host alone", () => {
  test("a role, a seat and an attach token are refused before their arguments are read, at the pre-check and in the reply", async () => {
    const effects: string[] = [];
    const world = harness({ extensions: [() => hostOnlyExtension(effects)] });
    const calls = [gym, asBuilder, attached].flatMap((principal) =>
      ARGUMENT_VARIANTS.map((args) => ({ principal, args })),
    );
    const answers = await Promise.all(
      calls.map(async ({ principal, args }) => ({
        reply: refusalOf(await world.as(principal).run("ledger", args)),
        precheck: precheckVerb({ features: world.features.ports, principal, verb: "ledger", args }),
      })),
    );
    const expected = calls.map(({ principal }) => {
      if (principal.kind === "attach") {
        return { reply: OUTSIDE_ATTACH, precheck: OUTSIDE_ATTACH };
      }
      return { reply: HOST_ONLY, precheck: HOST_ONLY };
    });
    expect(answers).toEqual(expected);
    expect(effects).toEqual([]);
  });

  test("the host's call runs, and its bad arguments are MALFORMED", async () => {
    const effects: string[] = [];
    const world = harness({ extensions: [() => hostOnlyExtension(effects)] });
    expect(replyOf(await world.run("ledger", { text: "kept" }))).toEqual({ by: "host" });
    expect(refusalOf(await world.run("ledger", { bad: true }))).toEqual({
      code: "MALFORMED",
      reason: "ledger takes no bad argument",
    });
    expect(effects).toEqual(["host"]);
  });
});
