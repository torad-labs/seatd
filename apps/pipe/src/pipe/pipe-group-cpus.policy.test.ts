import { describe, expect, test } from "bun:test";
import { groupCpusIn } from "./pipe-group-cpus.policy.ts";

const CONFIG = { root: "/srv/seatd", groupCpus: { checks: "12-15", "checks-gpu": "0,2-3" } };

describe("the CPUs a config names for a group", () => {
  test.each([
    { group: "checks", cpus: "12-15" },
    // A group's caps hold the groups inside it, so its CPUs do too, unless the inner one has its own.
    { group: "checks-nightly", cpus: "12-15" },
    { group: "checks-gpu", cpus: "0,2-3" },
    { group: "checks-gpu-one", cpus: "0,2-3" },
    { group: "desktop", cpus: undefined },
    // Only a dash nests: this is another group whose name begins the same.
    { group: "checkspot", cpus: undefined },
    { group: "constructor", cpus: undefined },
  ])("are $cpus for $group", ({ group, cpus }) => {
    expect(groupCpusIn(CONFIG, group)).toEqual({ ok: true, value: cpus });
  });

  test.each([{ config: {} }, { config: null }, { config: [] }, { config: "12-15" }])(
    "are none in $config",
    ({ config }) => {
      expect(groupCpusIn(config, "checks")).toEqual({ ok: true, value: undefined });
    },
  );

  const unreadable = [1, "", "all", "-p", "12-", "1,,2", "0-6:2", " 1", null, ["12-15"]];
  test.each(unreadable.map((cpus) => ({ cpus })))(
    "are refused by the group's name when written as $cpus",
    ({ cpus }) => {
      const read = groupCpusIn({ groupCpus: { checks: cpus } }, "checks");
      expect(read).toEqual({ ok: false, error: expect.stringContaining("groupCpus.checks must be") });
    },
  );

  test("are refused when the setting itself is no object", () => {
    expect(groupCpusIn({ groupCpus: "12-15" }, "checks").ok).toBe(false);
  });
});
