import { describe, expect, test } from "bun:test";
import { markedArgvOf, startMarkDirPrefixOf } from "./pipe-start-mark.policy.ts";

const MARK = ["flock", "--no-fork", "/run/user/1000/mark"];

describe("a launch with a start mark", () => {
  test("leaves the mark first inside the containment, before what else the wrapper runs", () => {
    const wrapper = ["systemd-run", "--scope", "--", "choom", "-n", "300", "--"];
    expect(markedArgvOf([...wrapper, "claude", "--", "x"], { wrapper, mark: MARK })).toEqual([
      "systemd-run",
      "--scope",
      "--",
      ...MARK,
      "choom",
      "-n",
      "300",
      "--",
      "claude",
      "--",
      "x",
    ]);
  });

  test("has none where only the program's own arguments hold the end of options", () => {
    const wrapper = ["contain"];
    expect(markedArgvOf([...wrapper, "claude", "--", "x"], { wrapper, mark: MARK })).toBeUndefined();
  });
});

describe("the folder a start mark is made in", () => {
  test.each([
    { runtime: "/run/user/1000/", tmpdir: "/var/tmp", base: "/run/user/1000" },
    { runtime: "", tmpdir: "/var/tmp", base: "/var/tmp" },
    { runtime: undefined, tmpdir: undefined, base: "/tmp" },
  ])("is in $base", ({ runtime, tmpdir, base }) => {
    const env = Object.fromEntries([
      ["XDG_RUNTIME_DIR", runtime],
      ["TMPDIR", tmpdir],
    ]);
    expect(startMarkDirPrefixOf(env)).toBe(`${base}/seatd-pipe-start-`);
  });
});
