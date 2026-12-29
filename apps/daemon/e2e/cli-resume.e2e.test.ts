import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { awaitAlive } from "./_awaits.ts";
import {
  bootCli,
  bootWithWorkDir,
  declareArgs,
  EXIT_FAILED,
  isSeatAlive,
  jsonOf,
  LONG_TEST_TIMEOUT_MS,
  providerFlags,
  seatd,
  seatdDriven,
  startSeat,
} from "./_cli.ts";
import { createFleetWorld, WAKE_TURN } from "./_fleet.ts";
import { lastSpecOf, pinnedSessionOf, scriptOf } from "./_harness.ts";
import { createRecording } from "./_recorded-process.ts";

/** Start, resume, restart and recover by `seatd` command. See `_cli.ts` for how the CLI is run. */

const RESTARTED_LINE = /^✓ restarted builder-a\n {2}pid {6}\d+\n {2}episode {2}seat_\d+\n/u;
const RECOVERED_A_LINE = /^ +✓ +builder-a +recovered +pid \d+ · wake sent$/mu;
const RECOVERED_B_LINE = /^ +✓ +builder-b +recovered +pid \d+ · wake sent$/mu;
/** A warning the daemon gave, which the CLI prints as a field under what it did. */
const WARNING_FIELD = /^ +warning +/mu;

const world = createFleetWorld();
afterEach(world.runAll);

describe("resume and restart by command", () => {
  test(
    "a live seat has nothing to resume, and resume and restart follow the provider's rules",
    async () => {
      const { daemon, workDir } = await bootWithWorkDir(world, {
        scriptFor: scriptOf(["ok\r\n", "ok\r\n", "ok\r\n"]),
      });
      await startSeat(daemon, workDir);
      const pinned = pinnedSessionOf(lastSpecOf(daemon.recording, "builder-a"));

      // A live seat has nothing to resume.
      const refused = await seatd(daemon, ["--json", "resume", "builder-a"]);
      expect(refused.exitCode).toBe(EXIT_FAILED);
      expect(jsonOf(refused).error).toBe("SPAWN_FAILED");

      const stopped = await seatdDriven(daemon, ["stop", "builder-a"]);
      expect(stopped.exitCode).toBe(0);
      await awaitAlive(daemon, "builder-a", { isAlive: false });
      const resumed = await seatdDriven(daemon, ["--json", "resume", "builder-a"]);
      expect(jsonOf(resumed).result).toMatchObject({ seat: "builder-a", wakeSent: true, warnings: [] });
      // Resume continues the session the start pinned, by id.
      expect(lastSpecOf(daemon.recording, "builder-a").args).toEqual([
        "--effort",
        "high",
        "--resume",
        pinned,
        "--name",
        "builder-a",
      ]);

      // Restart kills the live seat, waits until it is gone, and spawns it again, resuming the session
      // it is given.
      const restarted = await seatdDriven(daemon, ["restart", "builder-a", "--session", "a-session"]);
      expect(restarted.exitCode).toBe(0);
      expect(restarted.stdout).toMatch(RESTARTED_LINE);
      expect(restarted.stdout).not.toMatch(WARNING_FIELD);
      expect(lastSpecOf(daemon.recording, "builder-a").args).toEqual([
        "--effort",
        "high",
        "--resume",
        "a-session",
        "--name",
        "builder-a",
      ]);
      expect(await isSeatAlive(daemon, "builder-a")).toBe(true);
    },
    LONG_TEST_TIMEOUT_MS,
  );
});

function freshStart(workDir: string): string[] {
  return [
    "--json",
    "start",
    "builder-a",
    ...providerFlags(workDir),
    "--effort",
    "low",
    "--session",
    "an-old-session",
  ];
}

test(
  "start persists a fresh session; after daemon restart recover launches only the declaration not already resumed",
  async () => {
    const { home, workDir } = await world.newScene();
    const recording = createRecording();
    // The host turned the resume on: by default a seat with a conversation stays stopped (drain-resume-off).
    const options = {
      scriptFor: scriptOf(["ok\r\n"]),
      storage: "sqlite-file",
      recording,
      resumeAfterDrain: "on",
    } as const;
    const before = await bootCli(world, home, options);
    const declaration = await seatd(before, declareArgs("builder-b", { workDir, extra: [] }));
    expect(declaration.exitCode).toBe(0);
    const launch = await seatd(before, freshStart(workDir));
    expect(launch.exitCode).toBe(0);
    expect(jsonOf(launch)).toMatchObject({ ok: true, result: { warnings: ["discardedSessionIdWarning"] } });
    const spec = lastSpecOf(recording, "builder-a");
    const pinned = pinnedSessionOf(spec);
    expect(pinned).not.toBe("an-old-session");
    expect(spec.args).toEqual(["--effort", "low", "--session-id", pinned, "--name", "builder-a"]);
    const stored = jsonOf(await seatd(before, ["--json", "status", "builder-a"]));
    expect(stored.result).toMatchObject({ declaration: { workDir, effort: "low" } });
    expect(await before.stop()).toBe(0);

    const after = await bootCli(world, home, options);
    // The seat the graceful stop ended resumes on its own, on this host.
    await awaitAlive(after, "builder-a", { isAlive: true });
    const restarted = lastSpecOf(recording, "builder-a");
    expect(restarted.args).toEqual(["--effort", "low", "--resume", pinned, "--name", "builder-a"]);
    const listedBefore = (await seatd(after, ["list"])).stdout;
    expect(listedBefore).toContain("builder-a");
    expect(listedBefore).not.toContain("builder-b");

    // Each recovered seat is started fresh, woken as a start wakes it, and the CLI says so per seat.
    const recovered = await seatd(after, ["recover"]);
    expect(recovered.exitCode).toBe(0);
    expect(recovered.stdout).not.toMatch(RECOVERED_A_LINE);
    expect(recovered.stdout).toMatch(RECOVERED_B_LINE);
    expect(recovered.stdout).toStartWith("✓ recovered 1 declared seat\n");
    expect(recording.typedInto("builder-b")).toEqual([WAKE_TURN]);
    const recoveredSpec = lastSpecOf(recording, "builder-b");
    const [pin, named] = [pinnedSessionOf(recoveredSpec), ["--name", "builder-b"]] as const;
    expect(recoveredSpec.args).toEqual(["--effort", "high", "--session-id", pin, ...named]);

    const nothing = await seatd(after, ["--json", "recover"]);
    expect(nothing.exitCode).toBe(0);
    expect(jsonOf(nothing).result).toEqual({ recovered: [], failed: [] });
    expect((await seatd(after, ["recover"])).stdout).toBe("✓ nothing to recover\n");
    const listed = await seatd(after, ["list"]);
    expect(listed.stdout).toContain("builder-a");
    expect(listed.stdout).toContain("builder-b");
  },
  LONG_TEST_TIMEOUT_MS,
);
