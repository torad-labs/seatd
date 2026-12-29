import { describe, expect, test } from "bun:test";
import type { Result } from "../result.ts";
import { scopeCgroupPathOf } from "./cgroup-path.ts";

/*
 * Where a seat's scope sits in the cgroup tree, read from its leader's `/proc/<pid>/cgroup`: the unified line, cut at
 * the scope, so seat usage and process observation read the scope the seat was started in and never another one.
 */

const SCOPE = "seatd-spawn-files-00ab.scope";
const SLICE = "/user.slice/user-1000.slice/user@1000.service/app.slice";
const OUTSIDE: Result<string, string> = {
  ok: false,
  error: "the leader is outside its authoritative seat scope",
};
const UNAVAILABLE: Result<string, string> = { ok: false, error: "unified scope membership is unavailable" };

describe("the cgroup path of a leader's scope", () => {
  test("only the unique unified scope prefix counts, never a descendant, sibling or climb", () => {
    const scope = `${SLICE}/${SCOPE}`;
    expect(scopeCgroupPathOf(`1:name=systemd:/x\n0::${scope}/child\n`, SCOPE)).toEqual({
      ok: true,
      value: scope,
    });
    expect(scopeCgroupPathOf(`0::${scope}-sibling\n`, SCOPE)).toEqual(OUTSIDE);
    expect(scopeCgroupPathOf(`0::${SLICE}/${SCOPE}/${SCOPE}\n`, SCOPE)).toEqual(OUTSIDE);
    expect(scopeCgroupPathOf(`0::${SLICE}/../${SCOPE}\n`, SCOPE)).toEqual(UNAVAILABLE);
    expect(scopeCgroupPathOf("1:name=systemd:/x\n", SCOPE)).toEqual(UNAVAILABLE);
  });
});
