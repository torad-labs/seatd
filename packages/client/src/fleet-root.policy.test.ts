import { describe, expect, test } from "bun:test";
import type { Environment } from "@seatd/protocol/variable-names";
import { chooseTokenSource, describeTokenSource } from "./fleet-root.policy.ts";

/** An environment from name and value pairs; variable names are not camelCase, so they stay strings. */
function envOf(...pairs: ReadonlyArray<readonly [string, string]>): Environment {
  return Object.fromEntries(pairs);
}

// The root's own rule, which these commands share with the daemon and the client, is tested where it
// lives, in @seatd/protocol's root-folder.test.ts and the client's root-finder.integration.test.ts.

describe("the token a command uses", () => {
  const root = "/r";

  test("a seat acts as itself when its token is set under either name, otherwise the host token", () => {
    expect(chooseTokenSource({ env: envOf(["SEATD_SEAT_TOKEN", " tok "]), root, mode: "command" })).toEqual({
      ok: true,
      value: { kind: "env", variable: "SEATD_SEAT_TOKEN", token: "tok" },
    });
    expect(chooseTokenSource({ env: envOf(["TORAD_SEAT_TOKEN", " tok "]), root, mode: "command" })).toEqual({
      ok: true,
      value: { kind: "env", variable: "TORAD_SEAT_TOKEN", token: "tok" },
    });
    expect(chooseTokenSource({ env: envOf(), root, mode: "command" })).toEqual({
      ok: true,
      value: { kind: "hostFile", path: "/r/host.token" },
    });
    expect(chooseTokenSource({ env: envOf(), root: "/", mode: "command" })).toEqual({
      ok: true,
      value: { kind: "hostFile", path: "/host.token" },
    });
  });

  test("both names of the seat token set alike are that token, as in every seat seatd starts", () => {
    const both = envOf(["SEATD_SEAT_TOKEN", "tok"], ["TORAD_SEAT_TOKEN", "tok"]);
    expect(chooseTokenSource({ env: both, root, mode: "command" })).toEqual({
      ok: true,
      value: { kind: "env", variable: "SEATD_SEAT_TOKEN", token: "tok" },
    });
  });
});

describe("the token an attach uses", () => {
  const root = "/r";

  test("a command ignores the attach variables; attach reads its own first, then the seat's", () => {
    const all = envOf(["SEATD_ATTACH_TOKEN", "a"], ["TORAD_ATTACH_TOKEN", "a"], ["TORAD_SEAT_TOKEN", "s"]);
    expect(chooseTokenSource({ env: all, root, mode: "command" })).toMatchObject({
      value: { variable: "TORAD_SEAT_TOKEN" },
    });
    expect(chooseTokenSource({ env: all, root, mode: "attach" })).toMatchObject({
      value: { variable: "SEATD_ATTACH_TOKEN" },
    });
    const withoutFirst = envOf(["TORAD_ATTACH_TOKEN", "a2"], ["SEATD_SEAT_TOKEN", "s"]);
    expect(chooseTokenSource({ env: withoutFirst, root, mode: "attach" })).toMatchObject({
      value: { variable: "TORAD_ATTACH_TOKEN" },
    });
    const seatOnly = envOf(["TORAD_SEAT_TOKEN", "s"]);
    expect(chooseTokenSource({ env: seatOnly, root, mode: "attach" })).toMatchObject({
      value: { variable: "TORAD_SEAT_TOKEN" },
    });
  });

  // Rewritten in 10e: SEATD_ATTACH_TOKEN used to win over a different TORAD_ATTACH_TOKEN. Two values
  // for one setting are refused now, naming both variables (18-names.md section 2).
  test("two names of one token holding different tokens are a conflict, never a guess", () => {
    expect(
      chooseTokenSource({
        env: envOf(["SEATD_ATTACH_TOKEN", "a1"], ["TORAD_ATTACH_TOKEN", "a2"]),
        root,
        mode: "attach",
      }),
    ).toEqual({ ok: false, error: { names: ["SEATD_ATTACH_TOKEN", "TORAD_ATTACH_TOKEN"] } });
    const seatPair = envOf(["SEATD_SEAT_TOKEN", "s1"], ["TORAD_SEAT_TOKEN", "s2"]);
    expect(chooseTokenSource({ env: seatPair, root, mode: "command" })).toEqual({
      ok: false,
      error: { names: ["SEATD_SEAT_TOKEN", "TORAD_SEAT_TOKEN"] },
    });
    expect(chooseTokenSource({ env: seatPair, root, mode: "attach" })).toEqual({
      ok: false,
      error: { names: ["SEATD_SEAT_TOKEN", "TORAD_SEAT_TOKEN"] },
    });
  });

  test("attach never consults the seat's token once it has its own, so a seat-token conflict does not stop it", () => {
    const env = envOf(["SEATD_ATTACH_TOKEN", "a"], ["SEATD_SEAT_TOKEN", "s1"], ["TORAD_SEAT_TOKEN", "s2"]);
    expect(chooseTokenSource({ env, root, mode: "attach" })).toEqual({
      ok: true,
      value: { kind: "env", variable: "SEATD_ATTACH_TOKEN", token: "a" },
    });
  });
});

describe("the words that describe a token source", () => {
  const root = "/r";

  test("a source is described by its variable or its file, never by the token", () => {
    const chosen = chooseTokenSource({
      env: envOf(["SEATD_SEAT_TOKEN", "secret-value"]),
      root,
      mode: "command",
    });
    if (!chosen.ok) {
      throw new Error("one token name set cannot conflict");
    }
    expect(describeTokenSource(chosen.value)).toBe("$SEATD_SEAT_TOKEN");
    expect(describeTokenSource(chosen.value)).not.toContain("secret-value");
    expect(describeTokenSource({ kind: "hostFile", path: "/r/host.token" })).toBe("/r/host.token");
  });
});
