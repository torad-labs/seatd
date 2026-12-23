import { describe, expect, test } from "bun:test";
import { testsOn } from "@seatd/host/_platform-tests";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { inFolder } from "../adapters/host-files/_driven-scene.ts";
import { ENTRY, env, framesOf } from "../adapters/host-files/_managed-launch.ts";
import { SCOPE, SEAT, SEAT_TOKEN, until } from "./_pipe-scene.ts";
import { type Script, type StandIn, standIn } from "./_pipe-stand-in.ts";

/*
 * A launcher told to stop while it starts its program, by each way a caller's own launch starts one: the program is
 * told, or, if it does not run yet, never started.
 */

const STOPPED_LAUNCHER = Bun.fileURLToPath(
  new URL("../stream-v2/_stopped-launcher.adapter.ts", import.meta.url),
);
const HARNESS_MAP = Bun.fileURLToPath(
  new URL("../../../../fixtures/splice-harness-map/desktop-harnesses.v1.json", import.meta.url),
);
/** It ends by itself before long, so that one that was never told leaves nothing behind for good. */
const PROGRAM = ["/bin/sleep", "3"];
const TERM_EXIT = 143;

interface Ended {
  readonly exitCode: number | null;
  readonly signalCode: Bun.Subprocess["signalCode"];
  /** What its journal says of the program: that it started, and the signal that ended it. */
  readonly program: readonly unknown[];
}

function planOf(wrapper: readonly string[]): JsonValue {
  return {
    ok: true,
    result: { seat: SEAT, token: SEAT_TOKEN, argv: [...wrapper, ...PROGRAM], env: {}, scope: SCOPE },
  };
}

/** Runs a launcher in a folder of its own, tells it to stop as `stop` does, and answers how it all ended. */
async function endOf(
  launch: { readonly command: readonly string[]; readonly root?: string; readonly flags?: readonly string[] },
  stop: (launcher: Bun.Subprocess) => Promise<void> = () => Promise.resolve(),
): Promise<Ended> {
  return await inFolder(async (home) => {
    const { command, root = home, flags = [] } = launch;
    const journal = `${home}/journal`;
    const asked = ["--root", root, "--name", SEAT, "--stream-v2", journal, ...flags, "--", ...PROGRAM];
    const launcher = Bun.spawn([process.execPath, ...command, ...asked], {
      cwd: home,
      env: { ...env, ...Object.fromEntries([["HOME", home]]) },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      await stop(launcher);
      await launcher.exited;
      const { exitCode, signalCode } = launcher;
      const program = framesOf(journal).flatMap((frame) => {
        if (frame.kind === "process" && frame.command === PROGRAM[0]) {
          return [frame.signal ?? frame.event];
        }
        return [];
      });
      return { exitCode, signalCode, program };
    } finally {
      launcher.kill("SIGKILL");
      await launcher.exited;
    }
  });
}

async function withDaemon<Outcome>(
  script: Script,
  run: (daemon: StandIn) => Promise<Outcome>,
): Promise<Outcome> {
  const daemon = await standIn(script);
  try {
    return await run(daemon);
  } finally {
    daemon.end();
  }
}

const TOLD: Ended = { exitCode: TERM_EXIT, signalCode: null, program: ["started", "SIGTERM"] };
const NOT_STARTED: Ended = { exitCode: TERM_EXIT, signalCode: null, program: [] };

describe("a stop that comes as soon as the program is there reaches it", () => {
  const command = [STOPPED_LAUNCHER, "started"];

  test("without a seat", async () => {
    expect(await endOf({ command })).toEqual(TOLD);
  });

  test("without a seat, with models to switch to", async () => {
    expect(await endOf({ command, flags: ["--harness-map", HARNESS_MAP] })).toEqual(TOLD);
  });

  test("in a seat", async () => {
    await withDaemon({ pipeSpawn: planOf([]) }, async ({ root }) => {
      expect(await endOf({ command, root })).toEqual(TOLD);
    });
  });
});

/** Tells a launcher to stop while seatd has yet to answer that the seat's wrapper came to nothing. */
async function endAfterFailed(wrapper: string): Promise<Ended> {
  const script = { pipeSpawn: planOf([wrapper, "--"]), shouldHoldReports: true };
  return await withDaemon(script, (daemon) =>
    endOf({ command: [ENTRY], root: daemon.root }, async (launcher) => {
      await until(() => daemon.reports().length === 1, "the wrapper's failure is told");
      launcher.kill("SIGTERM");
    }),
  );
}

describe("a stop that comes once the seat's wrapper failed leaves the program unstarted", () => {
  test("by a wrapper that could not be started", async () => {
    expect(await endAfterFailed("/no/such/wrapper")).toEqual(NOT_STARTED);
  });

  testsOn("linux", () => {
    test("by a wrapper that could not make the scope", async () => {
      expect(await endAfterFailed("/bin/false")).toEqual(NOT_STARTED);
    });
  });
});
