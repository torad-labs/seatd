import { afterAll, expect, test } from "bun:test";
import { hostProcesses } from "../composition/platform.ts";
import { run } from "./_acp-carried-scene.ts";
import { stopNamed, stopsUnder, tokenNamed, watchNamed } from "./_acp-launch-stops-scene.ts";
import {
  announcedCommand,
  commandCall,
  heard,
  inScene,
  isProcessRunning,
  type Launched,
  ownGroup,
  type Scene,
} from "./_acp-launch-witness-scene.ts";
import { endOwned, ownFolder } from "./_acp-owned-processes.ts";
import type { WitnessLaunches } from "./acp-command-stop.adapter.ts";

/*
 * A shim names the program that records its arrival by the path of the translator that wrote it. The file at that
 * path can be replaced, while the translator runs, by the build before this one, which has no such program. The
 * shim then records its arrival as that build's own shim did, `<pid> <seconds>`, and a stop takes that build's proof
 * of it: the command is stopped as that build stopped it. Where the helper answers, nothing changes: its record and
 * its proof alone are taken, and an arrival of that build's beside one of this build's is two arrivals.
 *
 * Real shims and real shells, the real process table, and jobs that say each signal they are sent. What stands at
 * the helper's path is a program of the test's own: one that is no helper, or one that answers as the helper does.
 */

afterAll(endOwned);

const PLAIN = { isScheduleDenied: false };
/** A stop given this long answers a command that does not end as still running, at once. */
const AT_ONCE_MS = 20;
/** Long enough for a signal that was sent to have been said by the job. */
const SETTLE_MS = 300;
/** Says each stop signal it is sent, and goes on. */
const COUNTING = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done";
/** The words that run the helper in a shim, as far as the pid the shim passes it. */
const HELPER_WORDS = /'[^'\n]*'(?: '[^'\n]*')* (?="\$\$" "\$__seatd_d")/u;
const EARLIER_ARRIVAL = /^[1-9]\d* [1-9]\d*\n$/u;
const SECOND_MS = 1000;
const LONG_S = 1000;

/** Puts the program `script` at the helper's path of every shim of the scene, as a file replaced there would be. */
async function atHelperPath(scene: Scene, script: string): Promise<void> {
  const folder = `/tmp/seatd-earlier-helper-${crypto.randomUUID()}`;
  ownFolder(folder);
  await Bun.write(`${folder}/seatd-pipe`, `#!/bin/sh\n${script}\n`);
  run("chmod", "700", `${folder}/seatd-pipe`);
  const shims = await Array.fromAsync(new Bun.Glob("*").scan({ cwd: scene.witness.binDir }));
  await Promise.all(
    shims.map(async (name) => {
      const path = `${scene.witness.binDir}/${name}`;
      const text = await Bun.file(path).text();
      const replaced = text.replace(HELPER_WORDS, `'${folder}/seatd-pipe' `);
      if (replaced === text) {
        throw new Error(`the shim ${name} names no helper`);
      }
      await Bun.write(path, replaced);
    }),
  );
}

interface Counting {
  readonly child: Launched;
  readonly said: ReturnType<typeof heard>;
  /** The file the launch's arrival is recorded in. */
  readonly record: string;
  stops(): WitnessLaunches;
}

/**
 * One call as `agy` makes it: the hook first, then the launch. What its shim recorded is each case's to read, so
 * no record of this build's is waited for.
 */
async function begun(
  scene: Scene,
  call: { readonly callId: string; readonly command: string },
): Promise<Launched> {
  return scene.launch(await announcedCommand(scene.witness, commandCall(call.callId, call.command)));
}

async function counting(scene: Scene, callId: string): Promise<Counting> {
  const child = await begun(scene, { callId, command: COUNTING });
  const said = heard(child);
  await said.until("ready");
  const stops = (): WitnessLaunches =>
    stopsUnder({ witnessDir: scene.witness.dir, facts: hostProcesses, observeMs: AT_ONCE_MS });
  const token = tokenNamed(stops(), callId);
  if (token === undefined || token === "ambiguous") {
    throw new Error(`no one launch is bound to ${callId}`);
  }
  return { child, said, record: `${scene.witness.dir}/launches/${token}`, stops };
}

/** How many stop signals the job said it was sent over its whole life; the test ends it to read that. */
async function signalsOf(job: Counting): Promise<number> {
  await Bun.sleep(SETTLE_MS);
  ownGroup(process, job.child)();
  return (await job.said.rest()).split("\n").filter((line) => line === "term").length;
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

test.each(NOT_THE_HELPER)(
  "a shim whose helper's path holds a program that $program records its arrival as the build before did, and the command is stopped as that build stopped it: signalled once, whichever connection is asked, and not watched for an interrupt",
  async ({ script }) => {
    await inScene(PLAIN, async (scene) => {
      await atHelperPath(scene, script);
      const job = await counting(scene, "call-earlier");
      expect(await Bun.file(job.record).text()).toMatch(EARLIER_ARRIVAL);

      const first = job.stops();
      expect(watchNamed(first, "call-earlier")).toBeUndefined();
      expect((await stopNamed(first, "call-earlier")).outcome).toBe("pending");
      first.close();
      const second = job.stops();
      expect((await stopNamed(second, "call-earlier")).outcome).toBe("pending");
      expect(isProcessRunning(job.child.pid)).toBe(true);
      expect(await signalsOf(job)).toBe(1);
      second.close();
    });
  },
);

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

/** What a helper that answers does, and the arrival each leaves. */
const THE_HELPER_ANSWERS = [
  { answer: "refused", left: "" },
  { answer: "recorded", left: "" },
] as const;

test.each(THE_HELPER_ANSWERS)(
  "a shim whose helper answers $answer writes no arrival of its own: what the helper recorded, or nothing, is all the record holds, and with nothing the command is not identified",
  async ({ answer, left }) => {
    await inScene(PLAIN, async (scene) => {
      await atHelperPath(scene, `echo ${answer}; exit 1`);
      const job = await counting(scene, "call-answered");
      expect(await Bun.file(job.record).text()).toBe(left);
      const stops = job.stops();
      expect(await stopNamed(stops, "call-answered")).toEqual({ outcome: "unidentified" });
      expect(await signalsOf(job)).toBe(0);
      stops.close();
    });
  },
);

test("the helper itself, where it is, records this build's arrival and the shim adds none: the record is that one line", async () => {
  await inScene(PLAIN, async (scene) => {
    const job = await counting(scene, "call-helper");
    const arrival = await Bun.file(job.record).text();
    expect(arrival.startsWith("v1 ")).toBe(true);
    expect(arrival.trimEnd().split("\n")).toHaveLength(1);
    ownGroup(process, job.child)();
  });
});

/** An arrival of the build before's for the very shell, beside this build's arrival of it. */
const BESIDE = [
  { order: "after it", joined: (own: string, earlier: string): string => `${own}${earlier}` },
  { order: "before it", joined: (own: string, earlier: string): string => `${earlier}${own}` },
] as const;

test.each(BESIDE)(
  "an arrival as the build before wrote one, in a record $order this build's own, is a second arrival and never a weaker proof of the first: the launch is ambiguous, and nothing is signalled",
  async ({ joined }) => {
    await inScene(PLAIN, async (scene) => {
      const job = await counting(scene, "call-both");
      const own = await Bun.file(job.record).text();
      const earlier = `${job.child.pid} ${Math.floor(Date.now() / SECOND_MS)}\n`;
      await Bun.write(job.record, joined(own, earlier));
      const stops = job.stops();
      expect(await stopNamed(stops, "call-both")).toEqual({ outcome: "ambiguous" });
      expect(await signalsOf(job)).toBe(0);
      stops.close();
    });
  },
);

/** A second the build before's shim cannot have written for the shell the record names. */
const NOT_ITS_SECOND = [
  { second: "long before its process began", moved: -LONG_S },
  { second: "this host has not reached", moved: LONG_S },
] as const;

test.each(NOT_ITS_SECOND)(
  "an arrival as the build before wrote one that names a second $second is not that build's proof of it: the launch is of no known process, nothing is signalled, and nothing is called gone",
  async ({ moved }) => {
    await inScene(PLAIN, async (scene) => {
      await atHelperPath(scene, "exit 0");
      const job = await counting(scene, "call-another-life");
      const [pid, second] = (await Bun.file(job.record).text()).trim().split(" ");
      await Bun.write(job.record, `${pid} ${Number(second) + moved}\n`);
      const stops = job.stops();
      expect(await stopNamed(stops, "call-another-life")).toEqual({ outcome: "unversioned" });
      expect(isProcessRunning(job.child.pid)).toBe(true);
      expect(await signalsOf(job)).toBe(0);
      stops.close();
    });
  },
);
