import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import type { SimScript } from "#adapters/sim-backend/sim-backend.adapter.ts";
import type { ProcessSpec } from "#features/seats/seat-launcher.port.ts";
import { awaitValue } from "./_awaits.ts";
import {
  bootWithWorkDir,
  childEnvironment,
  isSeatAlive,
  providerFlags,
  SEATD_ENTRY,
  startSeat,
} from "./_cli.ts";
import { createFleetWorld, type FleetDaemon, type FleetWorld, SLOW_TEST_TIMEOUT_MS } from "./_fleet.ts";
import { scriptOf } from "./_harness.ts";

/**
 * `seatd attach` and `seatd start --attach` as a subprocess with a terminal-like standard input, over a
 * booted daemon. See `_cli.ts` for how the CLI is run.
 */

/** What start says before it hands the terminal over: the seat it started, then its pid under it. */
const STARTED_LINES = /started builder-b\n {2}pid {6}\d+\n {2}episode {2}seat_\d+\n/u;
/** The detach chord: the default prefix, Ctrl-A, then `d`. */
const DETACH_CHORD = "\u0001d";
/** The signal number that ends a process that will not end on its own. */
const SIGKILL_NUMBER = 9;
/** How long a detached `seatd` has to exit before it is killed, and what its exit code is then. */
const DETACH_WAIT_MS = 2000;
const NOT_EXITED = -1;
/** How long each probe waits for the seat's answer after typing into the attached terminal. */
const PROBE_WAIT_MS = 50;

const world = createFleetWorld();
afterEach(world.runAll);

/** A running `seatd` with a terminal-like standard input, whose output is collected as it arrives. */
interface AttachedRun {
  output(): string;
  type(text: string): void;
  /** The exit code, or -1 when the process had not exited in two seconds and was killed. */
  detach(): Promise<number>;
}

function spawnAttached(owner: FleetWorld, daemon: FleetDaemon, args: readonly string[]): AttachedRun {
  const child = Bun.spawn([process.execPath, SEATD_ENTRY, ...args], {
    env: childEnvironment({}, daemon.home.rootDir),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  let collected = "";
  const decoder = new TextDecoder();
  void (async (): Promise<void> => {
    for await (const chunk of child.stdout) {
      collected += decoder.decode(chunk, { stream: true });
    }
  })().catch((error: unknown) => {
    process.stderr.write(`cli-attach stdout collector failed: ${String(error)}\n`);
  });
  owner.onCleanup(() => {
    child.kill(SIGKILL_NUMBER);
  });
  const type = (text: string): void => {
    child.stdin.write(text);
    child.stdin.flush();
  };
  return {
    output: (): string => collected,
    type,
    detach: async (): Promise<number> => {
      type(DETACH_CHORD);
      const exitCode = await Promise.race([child.exited, Bun.sleep(DETACH_WAIT_MS).then(() => NOT_EXITED)]);
      if (exitCode === NOT_EXITED) {
        child.kill(SIGKILL_NUMBER);
      }
      return exitCode;
    },
  };
}

/** Types into the attached terminal until the seat's answer shows on it. The first write is typed until the attach has been accepted. */
async function awaitAttachedOutput(
  daemon: FleetDaemon,
  attached: AttachedRun,
  needle: string,
  what: string,
): Promise<void> {
  await awaitValue(
    daemon,
    async (): Promise<true | undefined> => {
      attached.type("hello\n");
      await Bun.sleep(PROBE_WAIT_MS);
      if (attached.output().includes(needle)) {
        return true;
      }
      return undefined;
    },
    { what },
  );
}

describe("seatd attach", () => {
  test(
    "detaching from one seat then starting another with --attach keeps their output and input separate",
    async () => {
      const { daemon, workDir } = await bootWithWorkDir(world, {
        scriptFor: (spec: ProcessSpec): SimScript =>
          scriptOf(["ok\r\n", `attach-seen-${spec.env.TORAD_SEAT}\r\n`])(spec),
      });
      await startSeat(daemon, workDir);

      const attached = spawnAttached(world, daemon, ["attach", "builder-a", "--raw"]);
      await awaitAttachedOutput(
        daemon,
        attached,
        "attach-seen-builder-a",
        "the seat's answer on the attached terminal",
      );

      expect(await attached.detach()).toBe(0);
      // Detaching leaves the seat running.
      expect(await isSeatAlive(daemon, "builder-a")).toBe(true);
      const before = daemon.recording.typedInto("builder-a").slice();

      const flags = ["start", "builder-b", ...providerFlags(workDir), "--attach", "--raw"];
      const started = spawnAttached(world, daemon, flags);
      await awaitAttachedOutput(
        daemon,
        started,
        "attach-seen-builder-b",
        "the started seat's answer on the started terminal",
      );

      expect(started.output()).toMatch(STARTED_LINES);
      expect(started.output()).not.toContain("attach-seen-builder-a");
      expect(await started.detach()).toBe(0);
      expect(daemon.recording.typedInto("builder-a")).toEqual(before);
      expect(await isSeatAlive(daemon, "builder-a")).toBe(true);
      expect(await isSeatAlive(daemon, "builder-b")).toBe(true);
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});
