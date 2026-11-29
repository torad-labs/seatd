import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { awaitAlive } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import {
  awaitLine,
  declareClaude,
  linesSaying,
  type Machine,
  newDrainMachine,
  RESUMED,
  specsOf,
  waitQuietly,
} from "./_drain-machine.ts";
import { SLOW_TEST_TIMEOUT_MS } from "./_fleet.ts";
import { type BootedDaemon, drive, lastSpecOf, pinnedSessionOf, unwrap } from "./_harness.ts";

/**
 * The resume after a graceful drain (15-fleet-commands.md section 2.5), on a host that set
 * `SEATD_RESUME_AFTER_DRAIN=on`: the machine of `_drain-machine.ts` boots with it on. What the product's default,
 * `off`, does is in `drain-resume-off.e2e.test.ts`.
 */

const cleanups = createCleanups();
afterEach(cleanups.runAll);

const newMachine = (): Promise<Machine> => newDrainMachine(cleanups);

/** Ends the daemon as a crash does: no drain, no graceful marker, every seat killed. */
async function crash(daemon: BootedDaemon): Promise<number> {
  daemon.host.close();
  daemon.root.signals.fail(new Error("e2e crash"));
  const code = await drive(daemon.root, daemon.exited);
  await daemon.root[Symbol.asyncDispose]();
  return code;
}

describe("after a graceful stop", () => {
  test(
    "each drained seat resumes its own session without a paid wake turn, and manually stopped seats stay stopped",
    async () => {
      const machine = await newMachine();
      const before = await machine.boot();
      await declareClaude(machine, before, { seat: "builder-a", extraArgs: ["--flag-one"] });
      await declareClaude(machine, before, { seat: "builder-b" });
      await declareClaude(machine, before, { seat: "builder-c" });
      unwrap(await before.host.start({ seat: "builder-a" }));
      unwrap(await before.host.start({ seat: "builder-c" }));
      const pinned = pinnedSessionOf(lastSpecOf(machine.recording, "builder-a"));
      // builder-c is stopped by hand before the drain, so its episode ends as the operator ended it.
      unwrap(await drive(before.root, before.host.stop("builder-c")));
      await awaitAlive(before, "builder-c", { isAlive: false });
      expect(await before.stop()).toBe(0);

      const after = await machine.boot();
      await awaitAlive(after, "builder-a", { isAlive: true });
      const line = await awaitLine(after, { logger: machine.logger, message: RESUMED });

      // It continues its own session and arguments without spending a wake turn.
      expect(lastSpecOf(machine.recording, "builder-a").args).toEqual([
        "--effort",
        "high",
        "--flag-one",
        "--resume",
        pinned,
        "--name",
        "builder-a",
      ]);
      expect(machine.recording.typedInto("builder-a")).toEqual([]);
      expect(line).toEqual({
        level: "info",
        message: RESUMED,
        fields: { resumed: ["builder-a"], skipped: [], failed: [] },
      });
      expect(unwrap(await after.host.alive("builder-b")).isAlive).toBe(false);
      expect(unwrap(await after.host.alive("builder-c")).isAlive).toBe(false);
      expect(specsOf(machine.recording, "builder-b")).toBe(0);
      expect(specsOf(machine.recording, "builder-c")).toBe(1);
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("after a graceful stop, a seat that cannot resume in its own session", () => {
  test(
    "a generic shell restarts while a resumable seat without a recorded session stays stopped",
    async () => {
      const machine = await newMachine();
      const before = await machine.boot();
      const { workDir } = machine;
      // A codex start pins no session: the daemon records the one it runs once it finds it on disk, and
      // this one never wrote any.
      unwrap(await before.host.declare({ seat: "codex-a", provider: "codex", workDir }));
      unwrap(await before.host.declare({ seat: "shell-a", provider: "/bin/bash", workDir }));
      unwrap(await before.host.start({ seat: "codex-a" }));
      unwrap(await before.host.start({ seat: "shell-a" }));
      expect(await before.stop()).toBe(0);

      const after = await machine.boot();
      const line = await awaitLine(after, { logger: machine.logger, message: RESUMED });

      expect(line.fields).toEqual({
        resumed: ["shell-a"],
        skipped: [{ seat: "codex-a", reason: "no session of its own is recorded" }],
        failed: [],
      });
      expect(specsOf(machine.recording, "codex-a")).toBe(1);
      expect(specsOf(machine.recording, "shell-a")).toBe(2);
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("across two graceful stops", () => {
  test(
    "a seat resumed after one graceful stop resumes the same session after the next",
    async () => {
      const machine = await newMachine();
      const first = await machine.boot();
      await declareClaude(machine, first, { seat: "builder-a" });
      unwrap(await first.host.start({ seat: "builder-a" }));
      const pinned = pinnedSessionOf(lastSpecOf(machine.recording, "builder-a"));
      expect(await first.stop()).toBe(0);

      const second = await machine.boot();
      await awaitAlive(second, "builder-a", { isAlive: true });
      expect(await second.stop()).toBe(0);
      const third = await machine.boot();
      await awaitAlive(third, "builder-a", { isAlive: true });

      // The start, then one resume after each stop, each in the session the start pinned.
      const args = machine.recording.specs
        .filter((spec) => spec.env.TORAD_SEAT === "builder-a")
        .map((spec) => spec.args);
      expect(args).toEqual([
        ["--effort", "high", "--session-id", pinned, "--name", "builder-a"],
        ["--effort", "high", "--resume", pinned, "--name", "builder-a"],
        ["--effort", "high", "--resume", pinned, "--name", "builder-a"],
      ]);
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("after a crash", () => {
  test(
    "no seat resumes, and recover starts each fresh, pinned to a new session",
    async () => {
      const machine = await newMachine();
      const before = await machine.boot();
      await declareClaude(machine, before, { seat: "builder-a" });
      unwrap(await before.host.start({ seat: "builder-a" }));
      const pinned = pinnedSessionOf(lastSpecOf(machine.recording, "builder-a"));
      expect(await crash(before)).toBe(1);

      const after = await machine.boot();
      await waitQuietly(after);
      expect(unwrap(await after.host.alive("builder-a")).isAlive).toBe(false);
      expect(specsOf(machine.recording, "builder-a")).toBe(1);
      expect(linesSaying(machine.logger, RESUMED)).toEqual([]);

      const recovered = unwrap(await after.host.recover());
      expect(recovered.recovered.map((started) => started.seat)).toEqual(["builder-a"]);
      const fresh = lastSpecOf(machine.recording, "builder-a");
      expect(fresh.args).toEqual([
        "--effort",
        "high",
        "--session-id",
        pinnedSessionOf(fresh),
        "--name",
        "builder-a",
      ]);
      expect(pinnedSessionOf(fresh)).not.toBe(pinned);
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});
