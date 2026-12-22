import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { testsOn } from "@seatd/host/_platform-tests";
import { hasUserManager } from "@seatd/host/linux/_cgroup-scope-world";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { pipeHost } from "../composition/platform.ts";
import { SEAT, SEAT_TOKEN } from "./_pipe-scene.ts";
import { standIn } from "./_pipe-stand-in.ts";
import { createPipeProcessDeps } from "./pipe-process.adapter.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * The start mark over real systemd scopes (32-pipe-seats.md section 2): a program that exits 1 as soon as it runs,
 * and a `systemd-run` that exits 1 because it could not make the scope. The launcher is kept from ever seeing the
 * program in its scope, as when it ends between two looks, so each launch comes to the choice between the two.
 */

const FAILED = 1;
const UNIT_SUFFIX_LENGTH = 8;
const SHELL = "/bin/sh";
/** Notes one run in the file it is given, then fails at once. */
const FAIL_AT_ONCE = 'echo ran >> "$0"; exit 1';

/** The launcher as its caller starts it. */
const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));

/** What the launcher says when it runs the program without a seat. */
const UNSEATED =
  "seatd-pipe: systemd-run exited 1 before the program reached its scope; the program runs without a seat";

interface Launched {
  readonly exit: number;
  readonly runs: number;
  readonly said: readonly string[];
}

/** One launch: the launcher's arguments, a home of the test's own that takes its journal, and what it says. */
interface Launch {
  readonly argv: readonly string[];
  readonly home: string;
  readonly said: string[];
}

/** Has `launch` start the failing program through `systemd-run` with these further scope options; counts its runs. */
async function countingRuns(
  scopeOptions: readonly string[],
  launch: (options: Launch) => Promise<number>,
): Promise<Launched> {
  const id = crypto.randomUUID();
  const scope = `seatd-spawn-mark-${id.slice(0, UNIT_SUFFIX_LENGTH)}.scope`;
  const home = mkdtempSync("/tmp/seatd-mark-");
  const runs = Bun.file(`${home}/runs`);
  const program = [SHELL, "-c", FAIL_AT_ONCE, runs.name ?? ""];
  const wrapper = ["systemd-run", "--user", "--scope", "--quiet", "--collect", `--unit=${scope}`];
  const pipeSpawn: JsonValue = {
    ok: true,
    result: {
      seat: SEAT,
      token: SEAT_TOKEN,
      argv: [...wrapper, ...scopeOptions, "--", ...program],
      env: {},
      scope,
    },
  };
  const daemon = await standIn({ pipeSpawn });
  const said: string[] = [];
  try {
    const argv = ["--root", daemon.root, "--name", SEAT, "--", ...program];
    const exit = await launch({ argv, home, said });
    let text = "";
    if (await runs.exists()) {
      text = await runs.text();
    }
    return { exit, runs: text.split("\n").filter((line) => line === "ran").length, said };
  } finally {
    daemon.end();
    rmSync(home, { force: true, recursive: true });
  }
}

/** The launch in this process, kept from ever seeing the program in its scope. */
function launchUnseen({ argv, home, said }: Launch): Promise<number> {
  const deps = createPipeProcessDeps(pipeHost(), pipeBindings.process);
  return runPipe(argv, {
    ...deps,
    env: { ...deps.env, ...Object.fromEntries([["XDG_STATE_HOME", home]]) },
    membershipOf: () => "outside",
    err: (line: string): void => {
      said.push(line);
    },
  });
}

/** The launch as a caller whose login ended makes it: the runtime folder its environment names is gone. */
async function launchLoggedOut({ argv, home, said }: Launch): Promise<number> {
  const launcher = Bun.spawn([process.execPath, PIPE, ...argv], {
    env: Object.fromEntries([
      ["PATH", Bun.env.PATH],
      ["HOME", home],
      ["XDG_RUNTIME_DIR", "/run/user/no-such-user"],
    ]),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const text = await new Response(launcher.stderr).text();
  said.push(...text.split("\n").filter((line) => line.startsWith("seatd-pipe: ")));
  return await launcher.exited;
}

testsOn("linux", () => {
  describe.skipIf(!hasUserManager())("a launch through systemd-run that exits 1 at once", () => {
    test("has run its program once, in its scope, when the program is what failed", async () => {
      const launched = await countingRuns([], launchUnseen);
      expect(launched.said).toEqual([]);
      expect(launched.runs).toBe(1);
      expect(launched.exit).toBe(FAILED);
    });

    test("runs its program once, without a seat, when the scope could not be made", async () => {
      const launched = await countingRuns(["-p", "Bogus=1"], launchUnseen);
      expect(launched.said).toEqual([UNSEATED]);
      expect(launched.runs).toBe(1);
      expect(launched.exit).toBe(FAILED);
    });

    test("runs its program once, without a seat, when the user's runtime folder is gone too", async () => {
      const launched = await countingRuns([], launchLoggedOut);
      expect(launched.said).toContain(UNSEATED);
      expect(launched.runs).toBe(1);
      expect(launched.exit).toBe(FAILED);
    });
  });
});
