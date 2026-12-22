import { afterAll, expect, test } from "bun:test";
import { readLaunchRecordSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import { hostProcesses } from "../composition/platform.ts";
import { stopNamed, stopsUnder, watchNamed } from "./_acp-launch-stops-scene.ts";
import {
  announcedCommand,
  commandCall,
  heard,
  inScene,
  isProcessRunning,
  isRunning,
  type Launched,
  launchCall,
  type Scene,
} from "./_acp-launch-witness-scene.ts";
import { endOwned, ownFolder, waitFor } from "./_acp-owned-processes.ts";
import { type ArrivalForm, arrivalLineOf, launchIdentityOf } from "./acp-launch-identity.policy.ts";

/*
 * What a command stop leaves alone, with its real parts: the hook, the shim, real jobs and the host's own process
 * reads. A stop that cannot show the processes are the named call's signals nothing and says which it is: a call
 * with no witnessed launch (`unidentified`), a launch whose pid another life holds (`none`), a launch an older build
 * recorded that its own proof does not hold of (`unversioned`), or a group nothing read of it proves to be the
 * launch's (`unverified`). What each left running is asked of the system (`isProcessRunning`).
 */

afterAll(endOwned);

const PLAIN = { isScheduleDenied: false };
const SERVE = "echo ready; exec sleep 600";
const DEAF = "trap '' TERM; echo ready; exec sleep 600";
const AT_ONCE_MS = 20;
const TICKS = /^\d+$/u;
const YEAR = /\d{4}$/u;
const SECOND_MS = 1000;
/** Longer ago, in seconds, than any command of a test began. */
const LONG_S = 1000;

async function serving(scene: Scene, callId: string, command: string): Promise<Launched> {
  const child = await launchCall(scene, { callId, command });
  await heard(child).until("ready");
  return child;
}

/** The start the shim recorded for a call, with its form, and the file it recorded it in. */
function recordOf(
  scene: Scene,
  callId: string,
): { readonly path: string; readonly start: string; readonly form: ArrivalForm } {
  const record = readLaunchRecordSync(scene.witness.dir, callId);
  if (record === undefined || record === "ambiguous") {
    throw new Error(`no launch is recorded for ${callId}`);
  }
  const identity = launchIdentityOf(record.arrivals);
  if (identity.kind !== "one") {
    throw new Error(`the launch recorded for ${callId} names no one shell`);
  }
  return {
    path: `${scene.witness.dir}/launches/${record.token}`,
    start: identity.start,
    form: identity.form,
  };
}

/** A start of the same form as `start` that is not it: another life of the same pid, as its record would name it. */
function anotherLifeOf(start: string): string {
  if (TICKS.test(start)) {
    return String(BigInt(start) + 1n);
  }
  return start.replace(YEAR, "1970");
}

test("a call no hook announced is not identified, and a command of the same words runs on", async () => {
  await inScene(PLAIN, async (scene) => {
    const neighbour = await serving(scene, "call-known", SERVE);
    const stops = stopsUnder({ witnessDir: scene.witness.dir, facts: hostProcesses });
    expect(await stopNamed(stops, "call-unknown")).toEqual({
      outcome: "unidentified",
    });
    expect(isProcessRunning(neighbour.pid)).toBe(true);
    expect(isRunning(neighbour)).toBe(true);
  });
});

test("a call whose announced shell never arrived is not identified, whatever runs its words", async () => {
  await inScene(PLAIN, async (scene) => {
    await announcedCommand(scene.witness, commandCall("call-unarrived", SERVE));
    // A backend that ignored the hook's rewrite runs the plain words: no shell of this call ever says its pid.
    const child = scene.launch(SERVE);
    await heard(child).until("ready");
    const stops = stopsUnder({ witnessDir: scene.witness.dir, facts: hostProcesses });
    expect(await stopNamed(stops, "call-unarrived")).toEqual({
      outcome: "unidentified",
    });
    expect(isProcessRunning(child.pid)).toBe(true);
  });
});

test("a job whose shell exited leaving a process running is not verified, and that process is not signalled", async () => {
  const folder = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-stop-orphan-${crypto.randomUUID()}`;
  const endFolder = ownFolder(folder);
  try {
    await inScene(PLAIN, async (scene) => {
      // What the shell leaves behind runs only as long as the test's own file exists: the test ends it by that alone.
      const keep = `${folder}/keep`;
      await Bun.write(keep, "");
      const command = `(trap 'echo signalled' TERM; while [ -e ${keep} ]; do sleep 0.05; done) & echo $!; echo ready`;
      const child = await launchCall(scene, { callId: "call-orphan", command });
      const said = heard(child);
      const left = Number((await said.until("ready")).split("\n")[0]);
      expect(Number.isSafeInteger(left) && left > 1).toBe(true);
      await child.exited;
      expect(isProcessRunning(left)).toBe(true);
      const lines: string[] = [];
      const stops = stopsUnder({
        witnessDir: scene.witness.dir,
        facts: hostProcesses,
        log: (line: string): void => {
          lines.push(line);
        },
      });
      const target = "call-orphan";
      expect(await stopNamed(stops, target)).toEqual({ outcome: "unverified" });
      expect(isProcessRunning(left)).toBe(true);
      expect(lines).toEqual([expect.stringContaining("call-orphan")]);
      endFolder();
      // Its output closes as the last of the job ends, by itself, which the system lists it as doing a moment later.
      expect(await said.rest()).not.toContain("signalled");
      await waitFor(
        () => !isProcessRunning(left),
        "the end of the process left running",
        () => false,
      );
      // With nothing of the group left, the command is simply no longer running.
      expect(await stopNamed(stops, target)).toEqual({ outcome: "none" });
    });
  } finally {
    endFolder();
  }
});

test("a record of another life of the pid, whose group still has a process, is not verified: nothing is signalled or called gone", async () => {
  await inScene(PLAIN, async (scene) => {
    const child = await serving(scene, "call-life", SERVE);
    const record = recordOf(scene, "call-life");
    // The number as an earlier launch's record would hold it, after that launch ended and the pid went on.
    const another = { pid: child.pid, form: record.form, start: anotherLifeOf(record.start) };
    await Bun.write(record.path, arrivalLineOf(another));
    const stops = stopsUnder({ witnessDir: scene.witness.dir, facts: hostProcesses });
    // The process that has the pid now leads a group of that number: whose it is, the table cannot say.
    expect(await stopNamed(stops, "call-life")).toEqual({ outcome: "unverified" });
    expect(isProcessRunning(child.pid)).toBe(true);
    expect(isRunning(child)).toBe(true);
  });
});

test("a start recorded to the second never names its process, though that very second is the running shell's: a pid reused inside one second is not signalled", async () => {
  await inScene(PLAIN, async (scene) => {
    const child = await serving(scene, "call-second", SERVE);
    const record = recordOf(scene, "call-second");
    const facts = hostProcesses();
    const read = facts?.identity(child.pid);
    if (facts === undefined || read?.kind !== "known") {
      throw new Error("the host could not read the shell");
    }
    const second = facts.startAs(read.value.start, "utc-ctime-seconds");
    if (second === undefined) {
      throw new Error("the host does not write a start's second");
    }
    // All a record to the second says of two lives of one pid inside that second is the same line.
    await Bun.write(record.path, arrivalLineOf({ pid: child.pid, form: "ctime", start: second }));
    const lines: string[] = [];
    const stops = stopsUnder({
      witnessDir: scene.witness.dir,
      facts: hostProcesses,
      log: (line: string): void => {
        lines.push(line);
      },
    });
    expect(await stopNamed(stops, "call-second")).toEqual({ outcome: "unverified" });
    expect(watchNamed(stops, "call-second")).toBeUndefined();
    expect(lines).toEqual([expect.stringContaining("names one life of a pid")]);
    expect(isProcessRunning(child.pid)).toBe(true);
    expect(isRunning(child)).toBe(true);
  });
});

test("a record an older build wrote, of a second long before the process that has its pid began, is of no known process: nothing is signalled, and nothing is called gone", async () => {
  await inScene(PLAIN, async (scene) => {
    const child = await serving(scene, "call-old", SERVE);
    const record = recordOf(scene, "call-old");
    // As the shim of an older build recorded a launch: a pid and the second it arrived in, with no version. The
    // second is long past, so the shell that has the pid now is no process that arrived in it.
    await Bun.write(record.path, `${child.pid} ${Math.floor(Date.now() / SECOND_MS) - LONG_S}\n`);
    const stops = stopsUnder({ witnessDir: scene.witness.dir, facts: hostProcesses });
    expect(await stopNamed(stops, "call-old")).toEqual({
      outcome: "unversioned",
    });
    expect(watchNamed(stops, "call-old")).toBeUndefined();
    expect(isProcessRunning(child.pid)).toBe(true);
    expect(isRunning(child)).toBe(true);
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

test.each([
  { label: "a platform with no process reads", facts: (): undefined => undefined },
  {
    label: "process reads that cannot be made",
    facts: (): never => {
      throw new Error("the process layout is not the one read");
    },
  },
])("on $label no launch is verified, and none is signalled", async ({ facts }) => {
  await inScene(PLAIN, async (scene) => {
    const child = await serving(scene, "call-unread", SERVE);
    const lines: string[] = [];
    const stops = stopsUnder({
      witnessDir: scene.witness.dir,
      facts,
      log: (line: string): void => {
        lines.push(line);
      },
    });
    expect(await stopNamed(stops, "call-unread")).toEqual({
      outcome: "unverified",
    });
    expect(isProcessRunning(child.pid)).toBe(true);
    expect(lines).toEqual([expect.stringContaining("call-unread")]);
  });
});

test("a connection that closes ends the watch of a command still running, with no exit said", async () => {
  await inScene(PLAIN, async (scene) => {
    const child = await serving(scene, "call-closing", DEAF);
    const stops = stopsUnder({
      witnessDir: scene.witness.dir,
      facts: hostProcesses,
      observeMs: AT_ONCE_MS,
    });
    const result = await stopNamed(stops, "call-closing");
    if (result.outcome !== "pending") {
      throw new Error(`the stop answered ${result.outcome}, not pending`);
    }
    stops.close();
    expect(await result.ended).toBe(false);
    expect(isProcessRunning(child.pid)).toBe(true);
  });
});
