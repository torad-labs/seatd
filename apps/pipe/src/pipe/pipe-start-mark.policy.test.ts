import { describe, expect, test } from "bun:test";
import { markedArgvOf, startMarkDirPrefixesOf } from "./pipe-start-mark.policy.ts";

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

describe("the folders a start mark may be made in", () => {
  test.each([
    { runtime: "/run/user/1000/", tmpdir: "/var/tmp", bases: ["/run/user/1000", "/var/tmp", "/tmp"] },
    { runtime: "", tmpdir: "/tmp/", bases: ["/tmp"] },
    { runtime: "relative", tmpdir: undefined, bases: ["/tmp"] },
  ])("are $bases, best first", ({ runtime, tmpdir, bases }) => {
    const env = Object.fromEntries([
      ["XDG_RUNTIME_DIR", runtime],
      ["TMPDIR", tmpdir],
    ]);
    expect(startMarkDirPrefixesOf(env)).toEqual(bases.map((base) => `${base}/seatd-pipe-start-`));
  });
});
