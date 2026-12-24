import { afterAll, expect, test } from "bun:test";
import { hostProcesses } from "../composition/platform.ts";
import { countingCommand, probeOf, signalsHeard } from "./_acp-counting-job.ts";
import { atHelperPath, begun, EARLIER_ARRIVAL, recordIn } from "./_acp-earlier-arrival-scene.ts";
import { stopNamed, stopsUnder, watchNamed } from "./_acp-launch-stops-scene.ts";
import {
  heard,
  inScene,
  isProcessRunning,
  type Launched,
  ownGroup,
  type Scene,
} from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import type { WitnessLaunches } from "./acp-command-stop.adapter.ts";

/*
 * A shim names the program that records its arrival by the path of the translator that wrote it. The file at that
 * path can be replaced, while the translator runs, by the build before this one, which has no such program. The
 * shim then records its arrival as that build's own shim did, `<pid> <seconds>`, and a stop takes that build's proof
 * of it: the command is stopped as that build stopped it. Where the helper answers, nothing changes: its record and
 * its proof alone are taken, and an arrival of that build's beside one of this build's is two arrivals. What a clock
 * set back after the launch changes of that proof, which is nothing, is in a file of its own
 * (`acp-command-stop-earlier-clock.adapter.integration.test.ts`).
 *
 * Real shims and real shells, the real process table, and jobs that say each signal they are sent. What stands at
 * the helper's path is a program of the test's own: one that is no helper, or one that answers as the helper does.
 */

afterAll(endOwned);

const PLAIN = { isScheduleDenied: false };
/** A stop given this long answers a command that does not end as still running, at once. */
const AT_ONCE_MS = 20;
const SECOND_MS = 1000;
const LONG_S = 1000;

interface Counting {
  readonly child: Launched;
  readonly said: ReturnType<typeof heard>;
  /** The marker the job answers (`_acp-counting-job.ts`). */
  readonly probe: string;
  /** The file the launch's arrival is recorded in. */
  readonly record: string;
  stops(): WitnessLaunches;
}

async function counting(scene: Scene, callId: string): Promise<Counting> {
  const probe = probeOf(scene);
  const child = await begun(scene, { callId, command: countingCommand(probe) });
  const said = heard(child);
  await said.until("ready");
  const stops = (): WitnessLaunches =>
    stopsUnder({ witnessDir: scene.witness.dir, facts: hostProcesses, observeMs: AT_ONCE_MS });
  return { child, said, probe, record: recordIn(scene, stops(), callId), stops };
}

/**
 * How many stop signals the job said it was sent before the test's marker (`signalsHeard`), asked once the last stop
 * was answered; the job is then ended by the test.
 */
async function signalsOf(job: Counting): Promise<number> {
  const signals = await signalsHeard(job.said, job.probe);
  ownGroup(process, job.child)();
  return signals;
}

/** What a program that is not this build's helper does when a shim runs it. */
const NOT_THE_HELPER = [
  { program: "says nothing and ends well", script: "exit 0" },
  {
    program: "says on its error output that it knows no such command and fails, as the build before does",
    script: "echo 'seatd-pipe: --acp-launch-start: command not found' >&2; exit 127",
  },
  {
    program: "says how it is used and fails, as a program given words it does not know",
    script: "echo usage; exit 2",
  },
] as const;

test("an unrecognized helper response uses the legacy arrival, with no watch and one signal across connections", async () => {
  for (const { program, script } of NOT_THE_HELPER) {
    await inScene(PLAIN, async (scene) => {
      await atHelperPath(scene, script);
      const job = await counting(scene, "call-earlier");
      expect(await Bun.file(job.record).text(), program).toMatch(EARLIER_ARRIVAL);

      const first = job.stops();
      expect(watchNamed(first, "call-earlier"), program).toBeUndefined();
      expect((await stopNamed(first, "call-earlier")).outcome, program).toBe("pending");
      first.close();
      const second = job.stops();
      expect((await stopNamed(second, "call-earlier")).outcome, program).toBe("pending");
      expect(isProcessRunning(job.child.pid), program).toBe(true);
      expect(await signalsOf(job), program).toBe(1);
      second.close();
    });
  }
});

test("a command stopped by the build before's proof that ends at the signal is answered as stopped", async () => {
  await inScene(PLAIN, async (scene) => {
    await atHelperPath(scene, "exit 0");
    const child = await begun(scene, { callId: "call-ends", command: "echo ready; exec sleep 30" });
    await heard(child).until("ready");
    const stops = stopsUnder({ witnessDir: scene.witness.dir, facts: hostProcesses });
    expect(await stopNamed(stops, "call-ends")).toMatchObject({ outcome: "stopped" });
    await child.exited;
    expect(isProcessRunning(child.pid)).toBe(false);
    stops.close();
  });
});

test("a recognized helper reply never lets the shim invent a missing arrival", async () => {
  for (const answer of ["refused", "recorded"]) {
    await inScene(PLAIN, async (scene) => {
      await atHelperPath(scene, `echo ${answer}; exit 1`);
      const job = await counting(scene, "call-answered");
      expect(await Bun.file(job.record).text(), answer).toBe("");
      const stops = job.stops();
      expect(await stopNamed(stops, "call-answered"), answer).toEqual({ outcome: "unidentified" });
      expect(await signalsOf(job), answer).toBe(0);
      stops.close();
    });
  }
});

test("the helper writes one current arrival; adding an older one on either side makes the launch ambiguous", async () => {
  await inScene(PLAIN, async (scene) => {
    const job = await counting(scene, "call-both");
    const own = await Bun.file(job.record).text();
    expect(own.startsWith("v1 ")).toBe(true);
    expect(own.trimEnd().split("\n")).toHaveLength(1);
    const earlier = `${job.child.pid} ${Math.floor(Date.now() / SECOND_MS)}\n`;
    for (const joined of [own + earlier, earlier + own]) {
      await Bun.write(job.record, joined);
      const stops = job.stops();
      expect(await stopNamed(stops, "call-both"), joined).toEqual({ outcome: "ambiguous" });
      stops.close();
    }
    expect(await signalsOf(job)).toBe(0);
  });
});

test("an arrival as the build before wrote one that names a second long before its process began is not that build's proof of it: the launch is of no known process, nothing is signalled, and nothing is called gone", async () => {
  await inScene(PLAIN, async (scene) => {
    await atHelperPath(scene, "exit 0");
    const job = await counting(scene, "call-another-life");
    const [pid, second] = (await Bun.file(job.record).text()).trim().split(" ");
    // The second another life of the pid arrived in: the process that has the pid now began long after it.
    await Bun.write(job.record, `${pid} ${Number(second) - LONG_S}\n`);
    const stops = job.stops();
    expect(await stopNamed(stops, "call-another-life")).toEqual({ outcome: "unversioned" });
    expect(isProcessRunning(job.child.pid)).toBe(true);
    expect(await signalsOf(job)).toBe(0);
    stops.close();
  });
});
