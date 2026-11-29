import { describe, expect, test } from "bun:test";
import { type CgroupPath, scopeCgroupPathOf } from "./cgroup-path.ts";

/*
 * Where a seat's scope sits in the cgroup tree, read from its leader's `/proc/<pid>/cgroup`: the unified line, cut at
 * the scope, so seat usage and process observation read the scope the seat was started in and never another one.
 */

const SCOPE = "seatd-spawn-files-00ab.scope";
const SLICE = "/user.slice/user-1000.slice/user@1000.service/app.slice";
const OUTSIDE: CgroupPath = { ok: false, error: "the leader is outside its authoritative seat scope" };
const UNAVAILABLE: CgroupPath = { ok: false, error: "unified scope membership is unavailable" };

describe("the cgroup path of a leader's scope", () => {
  test("is the unified line up to the scope's own segment, below a nested cgroup the leader moved into", () => {
    expect(scopeCgroupPathOf(`0::${SLICE}/${SCOPE}/inner\n`, SCOPE)).toEqual({
      ok: true,
      value: `${SLICE}/${SCOPE}`,
    });
  });

  test("reads the unified line among the legacy hierarchies' lines", () => {
    expect(scopeCgroupPathOf(`12:pids:/x\n0::${SLICE}/${SCOPE}\n`, SCOPE)).toEqual({
      ok: true,
      value: `${SLICE}/${SCOPE}`,
    });
  });

  test("is refused for a leader outside the scope, as a pid another process took would be", () => {
    expect(scopeCgroupPathOf(`0::${SLICE}/seatd-spawn-other-0001.scope\n`, SCOPE)).toEqual(OUTSIDE);
  });

  test("is refused for a line naming the scope twice, one climbing with .., or none at all", () => {
    expect(scopeCgroupPathOf(`0::${SLICE}/${SCOPE}/${SCOPE}\n`, SCOPE)).toEqual(OUTSIDE);
    expect(scopeCgroupPathOf(`0::${SLICE}/../${SCOPE}\n`, SCOPE)).toEqual(UNAVAILABLE);
    expect(scopeCgroupPathOf("1:name=systemd:/x\n", SCOPE)).toEqual(UNAVAILABLE);
  });
});
