import { describe, expect, test } from "bun:test";
import { commandOf, reasonOf } from "./_command-line-fixtures.ts";

/*
 * Seat groups from the command line (28-seat-groups.md): `groupSet` names a group and the caps to set on it, each as
 * the caller wrote it, since the daemon is the one that judges a cap; `groupStatus` names a group; and `declare` and
 * `start` put their seat in a group with `--group`.
 */

describe("groupSet", () => {
  test("carries the group and each cap given, as written, under the cap's name", () => {
    expect(
      commandOf(
        "groupSet",
        "space",
        "--memory-high",
        "8G",
        "--memory-max",
        "12G",
        "--cpu-quota",
        "400%",
        "--tasks-max",
        "4096",
        "--cpu-weight",
        "50",
        "--io-weight",
        "none",
      ),
    ).toEqual({
      name: "groupSet",
      group: "space",
      caps: {
        memoryHigh: "8G",
        memoryMax: "12G",
        cpuQuota: "400%",
        tasksMax: "4096",
        cpuWeight: "50",
        ioWeight: "none",
      },
    });
  });

  test("leaves out every cap not given, so the daemon keeps it", () => {
    expect(commandOf("groupSet", "space", "--tasks-max", "10")).toEqual({
      name: "groupSet",
      group: "space",
      caps: { tasksMax: "10" },
    });
    expect(commandOf("groupSet", "space")).toEqual({ name: "groupSet", group: "space", caps: {} });
  });

  test("needs a group, and refuses a flag that is not a cap", () => {
    expect(reasonOf("groupSet")).toBe("missing <group>");
    expect(reasonOf("groupSet", "space", "--memory", "1G")).toBe("unknown option --memory");
  });
});

describe("groupStatus", () => {
  test("names the group", () => {
    expect(commandOf("groupStatus", "space-programs")).toEqual({
      name: "groupStatus",
      group: "space-programs",
    });
    expect(reasonOf("groupStatus")).toBe("missing <group>");
  });
});

describe("--group on declare and start", () => {
  test("puts the declared or started seat in the group, and is left out when not given", () => {
    expect(commandOf("declare", "eli", "--provider", "claude", "--group", "space")).toMatchObject({
      request: { seat: "eli", group: "space" },
    });
    expect(commandOf("start", "eli", "--group", "space-programs")).toMatchObject({
      request: { seat: "eli", group: "space-programs" },
    });
    expect(commandOf("start", "eli")).toEqual({ name: "start", request: { seat: "eli" }, attach: undefined });
  });
});
