import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { createCleanups } from "./_cleanups.ts";
import {
  awaitLine,
  declareClaude,
  LEFT_OFF,
  linesSaying,
  type Machine,
  newDrainMachine,
  RESUMED,
  specsOf,
  waitQuietly,
} from "./_drain-machine.ts";
import { SLOW_TEST_TIMEOUT_MS } from "./_fleet.ts";
import { type BootedDaemon, unwrap } from "./_harness.ts";
import { pendingRecovery, recoveryCancellation } from "./_memory-holder-rig.ts";

/**
 * A graceful drain with `SEATD_RESUME_AFTER_DRAIN` off, the product's default (15-fleet-commands.md section 2.5): no
 * conversation comes back unasked, and everything else does. A seat whose profile resumes a session, or is woken
 * with a text when it starts, stays stopped and its pending restoration is cancelled, until it is asked for. A shell
 * or a program, which the daemon types nothing to, restarts from its declaration.
 */

const cleanups = createCleanups();
afterEach(cleanups.runAll);

const BUILDER = "builder-a";
const CLAW = "claw-a";

const newMachine = (): Promise<Machine> => newDrainMachine(cleanups);

/** Stops a daemon; a stop that was not graceful fails the test that set this up. */
async function stopGracefully(daemon: BootedDaemon): Promise<void> {
  const code = await daemon.stop();
  if (code !== 0) {
    throw new Error(`the daemon's stop ended with ${code}, not gracefully`);
  }
}

/** A machine whose first daemon, with the resume off, started the claude seat and stopped gracefully. */
async function builderStopped(): Promise<Machine> {
  const machine = await newMachine();
  const before = await machine.boot({ resumeAfterDrain: "off" });
  await declareClaude(machine, before, { seat: BUILDER });
  unwrap(await before.host.start({ seat: BUILDER }));
  await stopGracefully(before);
  return machine;
}

/**
 * A machine whose first daemon, with the resume off, started a seat of the openclaw program and stopped gracefully,
 * and the daemon booted after it. The built-in openclaw profile resumes no session and wakes with nothing;
 * `added.harnessProfiles` is what the host adds to it.
 */
async function afterClawStopped(added: {
  readonly harnessProfiles?: string;
}): Promise<{ readonly machine: Machine; readonly after: BootedDaemon }> {
  const machine = await newMachine();
  await Bun.write(`${machine.home.providerBinDir}/openclaw`, "");
  await Bun.spawn(["chmod", "755", `${machine.home.providerBinDir}/openclaw`]).exited;
  const options = { resumeAfterDrain: "off", ...added } as const;
  const before = await machine.boot(options);
  unwrap(await before.host.declare({ seat: CLAW, provider: "openclaw", workDir: machine.workDir }));
  unwrap(await before.host.start({ seat: CLAW }));
  await stopGracefully(before);
  return { machine, after: await machine.boot(options) };
}

describe("after a graceful stop with the resume off", () => {
  test(
    "no conversation resumes, and the log names the seats left stopped",
    async () => {
      const machine = await builderStopped();

      const after = await machine.boot({ resumeAfterDrain: "off" });
      const line = await awaitLine(after, { logger: machine.logger, message: LEFT_OFF });
      await waitQuietly(after);

      expect(line.fields).toEqual({ seats: [BUILDER] });
      expect(unwrap(await after.host.alive(BUILDER)).isAlive).toBe(false);
      expect(specsOf(machine.recording, BUILDER)).toBe(1);
      expect(linesSaying(machine.logger, RESUMED)).toEqual([]);
    },
    SLOW_TEST_TIMEOUT_MS,
  );

  test(
    "a shell, which has no conversation, restarts beside a conversation that stays stopped",
    async () => {
      const machine = await newMachine();
      const before = await machine.boot({ resumeAfterDrain: "off" });
      const { workDir } = machine;
      await declareClaude(machine, before, { seat: BUILDER });
      unwrap(await before.host.declare({ seat: "shell-a", provider: "/bin/bash", workDir }));
      unwrap(await before.host.start({ seat: BUILDER }));
      unwrap(await before.host.start({ seat: "shell-a" }));
      expect(await before.stop()).toBe(0);

      const after = await machine.boot({ resumeAfterDrain: "off" });
      const left = await awaitLine(after, { logger: machine.logger, message: LEFT_OFF });
      const line = await awaitLine(after, { logger: machine.logger, message: RESUMED });
      await waitQuietly(after);

      expect(left.fields).toEqual({ seats: [BUILDER] });
      expect(line.fields).toEqual({ resumed: ["shell-a"], skipped: [], failed: [] });
      expect(unwrap(await after.host.alive(BUILDER)).isAlive).toBe(false);
      expect(unwrap(await after.host.alive("shell-a")).isAlive).toBe(true);
      expect(specsOf(machine.recording, BUILDER)).toBe(1);
      expect(specsOf(machine.recording, "shell-a")).toBe(2);
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("with the resume off, a seat of a program that resumes no session", () => {
  test(
    "stays stopped when its profile wakes a started seat with a text",
    async () => {
      // A restart would type the wake text to its model, which starts a conversation nobody asked for.
      const woken = JSON.stringify([{ provider: "openclaw", wakeText: "seat lifecycle wake" }]);
      const { machine, after } = await afterClawStopped({ harnessProfiles: woken });
      const left = await awaitLine(after, { logger: machine.logger, message: LEFT_OFF });
      await waitQuietly(after);

      expect(left.fields).toEqual({ seats: [CLAW] });
      expect(unwrap(await after.host.alive(CLAW)).isAlive).toBe(false);
      expect(specsOf(machine.recording, CLAW)).toBe(1);
      expect(linesSaying(machine.logger, RESUMED)).toEqual([]);
    },
    SLOW_TEST_TIMEOUT_MS,
  );

  test(
    "restarts when its profile wakes with nothing, as a program does",
    async () => {
      const { machine, after } = await afterClawStopped({});
      const line = await awaitLine(after, { logger: machine.logger, message: RESUMED });
      await waitQuietly(after);

      expect(line.fields).toEqual({ resumed: [CLAW], skipped: [], failed: [] });
      expect(unwrap(await after.host.alive(CLAW)).isAlive).toBe(true);
      expect(specsOf(machine.recording, CLAW)).toBe(2);
      expect(linesSaying(machine.logger, LEFT_OFF)).toEqual([]);
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("with the resume off, a conversation left stopped", () => {
  test(
    "is not brought back by a later start with the resume on, though that start lists the same stop again",
    async () => {
      const machine = await builderStopped();

      // Every daemon of this machine starts its clock at the same moment, so the stop that ended the seat is never
      // older than the run before a later start. That is what a holder's graceful stop under a running daemon
      // leaves: a stop inside the run the next daemon reads its seats from.
      const off = await machine.boot({ resumeAfterDrain: "off" });
      const left = await awaitLine(off, { logger: machine.logger, message: LEFT_OFF });
      await waitQuietly(off);
      expect(left.fields).toEqual({ seats: [BUILDER] });
      expect(await pendingRecovery(machine.home)).toEqual([]);
      expect(await off.stop()).toBe(0);
      expect(await recoveryCancellation(machine.home, BUILDER)).toBeGreaterThan(0);

      const on = await machine.boot({ resumeAfterDrain: "on" });
      await waitQuietly(on);

      expect(unwrap(await on.host.alive(BUILDER)).isAlive).toBe(false);
      expect(specsOf(machine.recording, BUILDER)).toBe(1);
      expect(linesSaying(machine.logger, RESUMED)).toEqual([]);
    },
    SLOW_TEST_TIMEOUT_MS,
  );

  test(
    "comes back when it is asked for, and from then on a host that resumes restores it like any other seat",
    async () => {
      const machine = await builderStopped();

      const off = await machine.boot({ resumeAfterDrain: "off" });
      await awaitLine(off, { logger: machine.logger, message: LEFT_OFF });
      await waitQuietly(off);
      // He or a lead asks for it: the explicit resume clears the cancellation.
      unwrap(await off.host.resume(BUILDER));
      expect(unwrap(await off.host.alive(BUILDER)).isAlive).toBe(true);
      expect(await off.stop()).toBe(0);
      expect(await recoveryCancellation(machine.home, BUILDER)).toBeUndefined();

      const on = await machine.boot({ resumeAfterDrain: "on" });
      const line = await awaitLine(on, { logger: machine.logger, message: RESUMED });
      expect(line.fields).toEqual({ resumed: [BUILDER], skipped: [], failed: [] });
      expect(unwrap(await on.host.alive(BUILDER)).isAlive).toBe(true);
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});
