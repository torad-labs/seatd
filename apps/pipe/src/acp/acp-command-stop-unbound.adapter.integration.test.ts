import { afterAll, expect, test } from "bun:test";
import { hostProcesses } from "../composition/platform.ts";
import { launchFileOf } from "./_acp-carried-scene.ts";
import { stopNamed, stopsUnder, watchNamed, watchOf } from "./_acp-launch-stops-scene.ts";
import {
  announcedCommand,
  commandCall,
  heard,
  inScene,
  isProcessRunning,
  isRunning,
  launchCall,
  serving,
} from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { arrivalLineOf } from "./acp-launch-identity.policy.ts";

/*
 * What a command stop leaves alone, with its real parts: the hook, the shim, real jobs and the host's own process
 * reads. A stop that cannot show the processes are the named call's signals nothing and says which it is: a call
 * with no witnessed launch (`unidentified`), a launch whose pid another life holds (`none`), a launch an older build
 * recorded (`unversioned`), or a group nothing read of it proves to be the
 * launch's (`unverified`). What each left running is asked of the system (`isProcessRunning`).
 */

afterAll(endOwned);

const PLAIN = { isScheduleDenied: false };
const SERVE = "echo ready; exec sleep 600";
const DEAF = "trap '' TERM; echo ready; exec sleep 600";
const AT_ONCE_MS = 20;
const UNTIL_SEEN_MS = 60_000;
const SECOND_MS = 1000;

/** A start of the same form as `start` that is not it: another life of the same pid, as its record would name it. */
function anotherLifeOf(start: string): string {
  return String(BigInt(start) + 1n);
}

test("neither a missing announcement nor one without a matching arrival can stop an identical command", async () => {
  await inScene(PLAIN, async (scene) => {
    const neighbour = await serving(scene, "call-known", SERVE);
    const stops = stopsUnder({ witnessDir: scene.witness.dir, facts: hostProcesses });
    expect(await stopNamed(stops, "call-unknown")).toEqual({
      outcome: "unidentified",
    });
    expect(isProcessRunning(neighbour.pid)).toBe(true);
    expect(isRunning(neighbour)).toBe(true);
    await announcedCommand(scene.witness, commandCall("call-unarrived", SERVE));
    // A backend that ignored the hook's rewrite runs the plain words: no shell of this call ever says its pid.
    const child = scene.launch(SERVE);
    await heard(child).until("ready");
    expect(await stopNamed(stops, "call-unarrived")).toEqual({
      outcome: "unidentified",
    });
    expect(isProcessRunning(child.pid)).toBe(true);
    expect(isRunning(neighbour)).toBe(true);
    stops.close();
  });
});

test("neither a recycled pid nor an old arrival proves ownership of a live group", async () => {
  await inScene(PLAIN, async (scene) => {
    const target = "call-life";
    const child = await serving(scene, target, SERVE);
    const record = launchFileOf(scene.witness, target);
    const { pid } = child;
    const rows = [
      [
        "another life",
        arrivalLineOf({ pid, form: record.form, start: anotherLifeOf(record.start) }),
        "unverified",
        ["another process"],
      ],
      ["unversioned", `${pid} ${Math.floor(Date.now() / SECOND_MS)}\n`, "unversioned", []],
    ] as const;
    for (const [label, arrival, outcome, reasons] of rows) {
      const lines: string[] = [];
      await Bun.write(record.path, arrival);
      const stops = stopsUnder({
        witnessDir: scene.witness.dir,
        facts: hostProcesses,
        log: (line: string): void => {
          lines.push(line);
        },
      });
      expect(await stopNamed(stops, target), label).toEqual({ outcome });
      // A leaderless group can be watched; a record without a precise start cannot.
      expect(watchNamed(stops, target) !== undefined, label).toBe(label === "another life");
      expect(isProcessRunning(pid), label).toBe(true);
      expect(isRunning(child), label).toBe(true);
      expect(lines, label).toEqual(reasons.map((reason) => expect.stringContaining(reason)));
      stops.close();
    }
    // Restoring the original high-resolution start must make this exact group stoppable.
    await Bun.write(record.path, arrivalLineOf({ pid, form: record.form, start: record.start }));
    const verified = stopsUnder({
      witnessDir: scene.witness.dir,
      facts: hostProcesses,
      observeMs: UNTIL_SEEN_MS,
    });
    expect((await stopNamed(verified, target)).outcome).toBe("stopped");
    await child.exited;
    expect(child.signalCode).toBe("SIGTERM");
    verified.close();
  });
});

test("a witnessed shell that leads no process group of its own is not verified, and nothing is signalled", async () => {
  await inScene(PLAIN, async (scene) => {
    // In the test runner's own group: a signal to "its group" would end the runner and every test with it.
    const child = await launchCall(scene, { callId: "call-ungrouped", command: SERVE, isUngrouped: true });
    await heard(child).until("ready");
    const stops = stopsUnder({ witnessDir: scene.witness.dir, facts: hostProcesses });
    expect(await stopNamed(stops, "call-ungrouped")).toEqual({
      outcome: "unverified",
    });
    expect(isProcessRunning(child.pid)).toBe(true);
    expect(isRunning(child)).toBe(true);
  });
});

test("an unreadable host cannot authorize a stop even for a correctly witnessed shell", async () => {
  await inScene(PLAIN, async (scene) => {
    const target = "call-unread";
    const child = await serving(scene, target, SERVE);
    const readers = {
      unsupported: (): undefined => undefined,
      failed: (): never => {
        throw new Error("the process layout is not the one read");
      },
    };
    for (const [label, facts] of Object.entries(readers)) {
      const lines: string[] = [];
      const stops = stopsUnder({
        witnessDir: scene.witness.dir,
        facts,
        log: (line: string): void => {
          lines.push(line);
        },
      });
      expect(await stopNamed(stops, target), label).toEqual({ outcome: "unverified" });
      expect(isProcessRunning(child.pid), label).toBe(true);
      expect(lines, label).toEqual([expect.stringContaining(target)]);
      stops.close();
    }
  });
});

test("a deaf command stays pending until exit, and closing one connection ends only its watch", async () => {
  await inScene(PLAIN, async (scene) => {
    const child = await serving(scene, "call-closing", DEAF);
    const stops = stopsUnder({
      witnessDir: scene.witness.dir,
      facts: hostProcesses,
      observeMs: AT_ONCE_MS,
    });
    const ended = watchOf(await stopNamed(stops, "call-closing"));
    expect(isProcessRunning(child.pid)).toBe(true);
    expect(isRunning(child)).toBe(true);
    const other = stopsUnder({ witnessDir: scene.witness.dir, facts: hostProcesses, observeMs: AT_ONCE_MS });
    const otherEnded = watchOf(await stopNamed(other, "call-closing"));
    stops.close();
    expect(await ended).toBe(false);
    expect(isProcessRunning(child.pid)).toBe(true);
    child.kill("SIGKILL");
    expect(await otherEnded).toBe(true);
    expect(isProcessRunning(child.pid)).toBe(false);
    other.close();
  });
});
