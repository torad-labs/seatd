import { describe, expect, test } from "bun:test";
import type { BuiltIdentity } from "./build-identity.ts";
import { BUILDS_VERB, buildsResultWire, readBuildsResult } from "./verb-builds.ts";
import { VERB_ADDED_CAPABILITIES, VERB_TABLE } from "./verbs.ts";

/*
 * `builds` as a client reads it: the daemon's build, which every reply names, and its holder's, null from a holder
 * older than build identities and absent while there is none. It is a verb behind a capability, so the hello an
 * existing client reads is unchanged.
 */

const DAEMON: BuiltIdentity = {
  kind: "built",
  version: "0.2.0",
  commit: "a054e54",
  dirty: false,
  bun: "1.4.5",
  id: "one",
};
const HOLDER: BuiltIdentity = { ...DAEMON, version: "0.1.1", commit: "74dc550", id: "kept" };

describe("the builds reply", () => {
  test("reads back the daemon's build and its holder's as the daemon wrote them", () => {
    expect(readBuildsResult(buildsResultWire({ daemon: DAEMON, holder: HOLDER }))).toEqual({
      ok: true,
      value: { daemon: DAEMON, holder: HOLDER },
    });
    expect(readBuildsResult(buildsResultWire({ daemon: DAEMON, holder: null }))).toEqual({
      ok: true,
      value: { daemon: DAEMON, holder: null },
    });
    expect(buildsResultWire({ daemon: DAEMON, holder: undefined })).toEqual({
      daemon: { ...DAEMON },
    });
    expect(readBuildsResult({ daemon: { kind: "source", bun: "1.4.5" } })).toEqual({
      ok: true,
      value: { daemon: { kind: "source", bun: "1.4.5" }, holder: undefined },
    });
  });

  test("a holder build this client cannot read is one that names none, and a reply with no daemon build is refused", () => {
    expect(readBuildsResult({ daemon: { ...DAEMON }, holder: "0.1.1" })).toMatchObject({
      ok: true,
      value: { holder: null },
    });
    expect(readBuildsResult({ holder: null }).ok).toBe(false);
  });

  test("is asked with no arguments, behind the builds capability, which takes the hello's place after pipe-seat-rename", () => {
    expect(VERB_TABLE.builds).toBe(BUILDS_VERB);
    expect(BUILDS_VERB.parseArguments(undefined)).toEqual({ ok: true, value: {} });
    expect(VERB_ADDED_CAPABILITIES.find((added) => added.capability === "builds")).toEqual({
      capability: "builds",
      place: 51,
      optIn: undefined,
    });
  });
});
