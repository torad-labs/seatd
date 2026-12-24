import { describe, expect, test } from "bun:test";
import { groupCpusIn } from "./pipe-group-cpus.policy.ts";

const CONFIG = { root: "/srv/seatd", groupCpus: { checks: "12-15", "checks-gpu": "0,2-3" } };

describe("the CPUs a config names for a group", () => {
  test("the nearest dash-delimited group supplies the CPUs, never a lookalike or inherited key", () => {
    for (const { group, cpus } of [
      { group: "checks", cpus: "12-15" },
      // A group's caps hold the groups inside it, so its CPUs do too, unless the inner one has its own.
      { group: "checks-nightly", cpus: "12-15" },
      { group: "checks-gpu", cpus: "0,2-3" },
      { group: "checks-gpu-one", cpus: "0,2-3" },
      { group: "desktop", cpus: undefined },
      // Only a dash nests: this is another group whose name begins the same.
      { group: "checkspot", cpus: undefined },
      { group: "constructor", cpus: undefined },
    ]) {
      expect(groupCpusIn(CONFIG, group), group).toEqual({ ok: true, value: cpus });
    }
  });

  test("missing configuration imposes no limit but an explicit non-object is refused", () => {
    for (const invalid of [{}, null, [], "12-15"]) {
      expect(groupCpusIn(invalid, "checks"), JSON.stringify(invalid)).toEqual({ ok: true, value: undefined });
    }
    expect(groupCpusIn({ groupCpus: "12-15" }, "checks")).toEqual({
      ok: false,
      error: "groupCpus must be an object of CPU lists by group",
    });
  });

  test("an unreadable CPU list is refused by the group's name", () => {
    for (const cpus of [1, "", "all", "-p", "12-", "1,,2", "0-6:2", " 1", null, ["12-15"]]) {
      const read = groupCpusIn({ groupCpus: { checks: cpus } }, "checks");
      expect(read, JSON.stringify(cpus)).toEqual({
        ok: false,
        error: expect.stringContaining("groupCpus.checks must be"),
      });
    }
  });
});
