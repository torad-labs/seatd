import { afterAll, expect, test } from "bun:test";
import { hostProcesses } from "../composition/platform.ts";
import { stopNamed, stopsUnder, tokenNamed, watchNamed } from "./_acp-launch-stops-scene.ts";
import {
  announcedCommand,
  commandCall,
  heard,
  inScene,
  isProcessRunning,
  type Launched,
  launchCall,
  ownGroup,
  type Scene,
} from "./_acp-launch-witness-scene.ts";
import { endOwned, ownFolder } from "./_acp-owned-processes.ts";
import type { WitnessLaunches } from "./acp-command-stop.adapter.ts";
import type { CommandStopResult } from "./acp-session-deps.types.ts";

/*
 * The watch of a witnessed launch that signals nothing (`watchCommand`), with its real parts: the hook, the shim, real
 * jobs and the real process table. It is for a command whose turn was interrupted, which no Stop named. What the watch
 * says is checked against what the system says of the processes the test itself started, and against what the job
 * says it was sent.
 */

afterAll(endOwned);

const PLAIN = { isScheduleDenied: false };
/** A stop given this long answers a command that does not end as still running, at once. */
const AT_ONCE_MS = 20;
/** Long enough for several looks of a watch at a group that still runs. */
const SEVERAL_LOOKS_MS = 150;
/** Says each stop signal it is sent, and goes on. */
const COUNTING = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done";
/** Ends at the first stop signal it is sent. */
const ENDS_AT_ONCE = "echo ready; exec sleep 30";
/** A stop's wait shorter than the longest a watch leaves between two looks. */
const SHORTER_THAN_A_LOOK_MS = 1000;
/** How long a watch has run once its looks are as far apart as they grow, and its next look is not yet due. */
const LOOKS_AT_LONGEST_MS = 2700;
/** That test's own limit: it waits for the watch to age on purpose, which Bun's default leaves little room beside. */
const LONG_WATCHED_TEST_MS = 15_000;

function launchesOf(scene: Scene): WitnessLaunches {
  return stopsUnder({ witnessDir: scene.witness.dir, facts: hostProcesses, observeMs: AT_ONCE_MS });
}

/** One call as `agy` makes it, once its job has said it is under way; what it says is read as it comes. */
async function serving(
  scene: Scene,
  callId: string,
): Promise<{ readonly child: Launched; readonly said: ReturnType<typeof heard> }> {
  const child = await launchCall(scene, { callId, command: COUNTING });
  const said = heard(child);
  await said.until("ready");
  return { child, said };
}

/** What the watch has settled with after `ms`, or `"watching"` while it has not. */
async function after(watched: Promise<boolean> | undefined, ms: number): Promise<boolean | "watching"> {
  if (watched === undefined) {
    throw new Error("the launch was not watched");
  }
  return await Promise.race([watched, Bun.sleep(ms).then((): "watching" => "watching")]);
}

/** The watch a stop that did not see its command end is left waiting on. */
function watchOf(result: CommandStopResult): Promise<boolean> {
  if (result.outcome !== "pending") {
    throw new Error(`the stop answered ${result.outcome}, not pending`);
  }
  return result.ended;
}

function signalsIn(said: string): readonly string[] {
  return said.split("\n").filter((line) => line === "term");
}

test("a watch signals nothing, and says the command gone only once every process of it has ended", async () => {
  await inScene(PLAIN, async (scene) => {
    const { child, said } = await serving(scene, "call-watch");
    const endGroup = ownGroup(process, child);
    try {
      const watching = launchesOf(scene);
      const watched = watchNamed(watching, "call-watch");
      const closing = launchesOf(scene);
      const closed = watchNamed(closing, "call-watch");
      closing.close();
      expect(await closed).toBe(false);
      expect(isProcessRunning(child.pid)).toBe(true);
      expect(await after(watched, SEVERAL_LOOKS_MS)).toBe("watching");
      expect(isProcessRunning(child.pid)).toBe(true);
      // The test's own end of it: the watch says the exit when it happens.
      endGroup();
      expect(await watched).toBe(true);
      expect(isProcessRunning(child.pid)).toBe(false);
      expect(signalsIn(await said.rest())).toEqual([]);
      // A fresh connection can still tell the ended job from a launch it never saw.
      const reopened = launchesOf(scene);
      expect(await watchNamed(reopened, "call-watch")).toBe(true);
      expect(watchNamed(reopened, "call-never")).toBeUndefined();
      reopened.close();
    } finally {
      endGroup();
    }
  });
});

test("an end is told of a command whose shell was not under way yet when it was asked about", async () => {
  await inScene(PLAIN, async (scene) => {
    const launches = launchesOf(scene);
    const command = await announcedCommand(scene.witness, commandCall("call-early", "echo ready"));
    const token = tokenNamed(launches, "call-early");
    const ended = launches.commandEnds({ taskId: "call-early", token });
    expect(await after(ended, SEVERAL_LOOKS_MS)).toBe("watching");
    scene.launch(command);
    expect(await ended).toBe(true);
  });
});

test("a command that never started is waited for only as long as its connection is open", async () => {
  await inScene(PLAIN, async (scene) => {
    const launches = launchesOf(scene);
    await announcedCommand(scene.witness, commandCall("call-never", "echo ready"));
    const token = tokenNamed(launches, "call-never");
    const ended = launches.commandEnds({ taskId: "call-never", token });
    launches.close();
    expect(await ended).toBe(false);
  });
});

test("a stop of a command already watched still signals it, once, and both wait on the one watch", async () => {
  await inScene(PLAIN, async (scene) => {
    const { child, said } = await serving(scene, "call-both");
    const endGroup = ownGroup(process, child);
    try {
      const launches = launchesOf(scene);
      const target = "call-both";
      const watched = watchNamed(launches, target);
      const first = await stopNamed(launches, target);
      await said.until("term");
      const second = await stopNamed(launches, target);
      // The stop's watch is the one begun before it, and a watch asked for after the stop is the same again.
      expect(watchOf(first)).toBe(watchOf(second));
      expect(watched).toBe(watchOf(first));
      expect(watchNamed(launches, target)).toBe(watchOf(first));
      expect(isProcessRunning(child.pid)).toBe(true);
      endGroup();
      expect(await watched).toBe(true);
      expect(signalsIn(await said.rest())).toHaveLength(1);
    } finally {
      endGroup();
    }
  });
});

test(
  "a stop of a command watched for a while sees it end inside its wait, however far apart the watch's looks have grown",
  async () => {
    await inScene(PLAIN, async (scene) => {
      const target = "call-long-watched";
      const child = await launchCall(scene, { callId: target, command: ENDS_AT_ONCE });
      const endGroup = ownGroup(process, child);
      try {
        await heard(child).until("ready");
        const launches = stopsUnder({
          witnessDir: scene.witness.dir,
          facts: hostProcesses,
          observeMs: SHORTER_THAN_A_LOOK_MS,
        });
        // A carried row's watch is begun when it is drawn, long before Desktop's Stop: by then it looks only now and
        // then. That the watch still settles once its command is gone is the test before this one's.
        expect(watchNamed(launches, target)).toBeDefined();
        await Bun.sleep(LOOKS_AT_LONGEST_MS);
        // The command ends as soon as it is signalled, so its end comes well inside the stop's wait, and is said.
        expect(await stopNamed(launches, target)).toEqual({ outcome: "stopped" });
        await child.exited;
        expect(child.signalCode).toBe("SIGTERM");
      } finally {
        endGroup();
      }
    });
  },
  LONG_WATCHED_TEST_MS,
);

test("a leaderless group is watched but never signalled, and Stop reports gone only after its last member exits", async () => {
  const folder = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-watch-orphan-${crypto.randomUUID()}`;
  const endFolder = ownFolder(folder);
  try {
    await inScene(PLAIN, async (scene) => {
      // What the shell leaves behind runs only as long as the test's own file exists: the test ends it by that alone.
      const keep = `${folder}/keep`;
      await Bun.write(keep, "");
      const command = `(trap 'echo term; echo signalled' TERM; while [ -e ${keep} ]; do sleep 0.05; done) & echo $!; echo ready`;
      const child = await launchCall(scene, { callId: "call-orphan", command });
      const said = heard(child);
      const left = Number((await said.until("ready")).split("\n")[0]);
      expect(Number.isSafeInteger(left) && left > 1).toBe(true);
      await child.exited;
      const target = "call-orphan";
      expect(isProcessRunning(left)).toBe(true);
      const watched = watchNamed(launchesOf(scene), target);
      const lines: string[] = [];
      const stops = stopsUnder({
        witnessDir: scene.witness.dir,
        facts: hostProcesses,
        log: (line: string): void => {
          lines.push(line);
        },
      });
      expect(await stopNamed(stops, target)).toEqual({ outcome: "unverified" });
      expect(isProcessRunning(left)).toBe(true);
      expect(lines).toEqual([expect.stringContaining(target)]);
      expect(await after(watched, SEVERAL_LOOKS_MS)).toBe("watching");
      expect(isProcessRunning(left)).toBe(true);
      endFolder();
      expect(await watched).toBe(true);
      expect(isProcessRunning(left)).toBe(false);
      const output = await said.rest();
      expect(signalsIn(output)).toEqual([]);
      expect(output).not.toContain("signalled");
      expect(await stopNamed(stops, target)).toEqual({ outcome: "none" });
      stops.close();
    });
  } finally {
    endFolder();
  }
});
