import { describe, expect, test } from "bun:test";
import { commandOf, reasonOf } from "./_command-line-fixtures.ts";

describe("seat groups", () => {
  test("the group is required, and only explicitly named caps reach it with their original units and reset markers", () => {
    const caps = {
      memoryHigh: "8G",
      memoryMax: "12G",
      cpuQuota: "400%",
      tasksMax: "4096",
      cpuWeight: "50",
      ioWeight: "none",
    };
    const args = [
      "--memory-high=8G",
      "--memory-max=12G",
      "--cpu-quota=400%",
      "--tasks-max=4096",
      "--cpu-weight=50",
      "--io-weight=none",
    ];
    expect(commandOf("groupSet", "space", ...args)).toEqual({ name: "groupSet", group: "space", caps });
    expect(commandOf("groupSet", "space", "--tasks-max", "10")).toStrictEqual({
      name: "groupSet",
      group: "space",
      caps: { tasksMax: "10" },
    });
    expect(commandOf("groupSet", "space")).toEqual({ name: "groupSet", group: "space", caps: {} });
    expect(commandOf("groupStatus", "space")).toEqual({ name: "groupStatus", group: "space" });
    expect(reasonOf("groupSet", ...args)).toBe("missing <group>");
    expect(reasonOf("groupSet", "space", ...args, "--memory", "1G")).toBe("unknown option --memory");
  });
});
