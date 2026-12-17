import { describe, expect, test } from "bun:test";
import { type BuiltIdentity, starterBuildEntry } from "@seatd/protocol/build-identity";
import { ACP_LAUNCH_HOOK_FLAG, ACP_LAUNCH_START_FLAG } from "./pipe-model-launch.policy.ts";
import { starterMismatchLine } from "./pipe-starter-build.policy.ts";

/*
 * Right after an install, every open session's launcher is the old build and the `seatd-pipe` file it runs next is the
 * new one. A translator says so once, when it starts. The hook an agent runs before every tool call says nothing, so
 * the stderr a failed turn shows is never filled with the line.
 */

const NEW: BuiltIdentity = {
  kind: "built",
  version: "0.2.0",
  commit: "a054e54",
  dirty: false,
  bun: "1.4.5",
  id: "new",
};
const [, OLD_LAUNCHER] = starterBuildEntry({ ...NEW, version: "0.1.1", commit: "74dc550", id: "old" });

describe("a seatd-pipe started by a launcher of another build", () => {
  test.each(["--acp", "--codex"])("the %s translator says so once, as it starts", (mode) => {
    expect(starterMismatchLine({ args: [mode, "agy"], own: NEW, given: OLD_LAUNCHER })).toStartWith(
      `seatd-pipe: seatd-pipe ${mode} is 0.2.0 (a054e54, Bun 1.4.5, build new), and the seatd program that started it is 0.1.1`,
    );
  });

  test.each([ACP_LAUNCH_HOOK_FLAG, ACP_LAUNCH_START_FLAG])(
    "%s, which an agent runs on every tool call, writes nothing to stderr",
    (mode) => {
      expect(
        starterMismatchLine({ args: [mode, "/tmp/witness"], own: NEW, given: OLD_LAUNCHER }),
      ).toBeUndefined();
    },
  );

  test("a translator of the launcher's own build says nothing", () => {
    const [, sameLauncher] = starterBuildEntry(NEW);

    expect(starterMismatchLine({ args: ["--acp"], own: NEW, given: sameLauncher })).toBeUndefined();
  });
});
