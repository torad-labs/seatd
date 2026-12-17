import { afterAll, expect, test } from "bun:test";
import { hostProcesses } from "../composition/platform.ts";
import { run } from "./_acp-carried-scene.ts";
import { stopNamed, stopsUnder, tokenNamed } from "./_acp-launch-stops-scene.ts";
import {
  heard,
  inScene,
  isProcessRunning,
  type Launched,
  launchCall,
  ownGroup,
  type Scene,
} from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import type { WitnessLaunches } from "./acp-command-stop.adapter.ts";
import { forgetIntent, markOf, noteIntent } from "./acp-command-stop-markers.adapter.ts";

/*
 * A command is sent its stop signal at most once, whichever connection or translator is asked: what a stop did is
 * read from the launch's own folder. A stop of which the folder does not say that its signal was sent is uncertain:
 * it is neither sent again nor claimed. And that no stop was begun is read from the folder too, by the record the
 * launch's announcement made: a launch whose mark is missing, and which has no such record, has lost what was done
 * to it, and is sent nothing. So has one whose mark says a signal was sent while that record is still there: no stop
 * leaves the two together. Real jobs that say each signal they are sent, and the real process table.
 */

afterAll(endOwned);

const PLAIN = { isScheduleDenied: false };
/** A stop given this long answers a command that does not end as still running, at once. */
const AT_ONCE_MS = 20;
const OWNER_ONLY = "600";
/** Says each stop signal it is sent, and goes on, saying a round of its loop each time it has gone round. */
const COUNTING = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; echo tick; done";

interface Stopping {
  readonly child: Launched;
  readonly said: ReturnType<typeof heard>;
  readonly token: string;
  /** Another connection, or another translator, that holds the same folder: it remembers nothing of the first. */
  stops(log?: string[]): WitnessLaunches;
}

async function counting(scene: Scene, callId: string): Promise<Stopping> {
  const child = await launchCall(scene, { callId, command: COUNTING });
  const said = heard(child);
  await said.until("ready");
  const stops = (log: string[] = []): WitnessLaunches =>
    stopsUnder({
      witnessDir: scene.witness.dir,
      facts: hostProcesses,
      observeMs: AT_ONCE_MS,
      log: (line: string): void => {
        log.push(line);
      },
    });
  const token = tokenNamed(stops(), callId);
  if (token === undefined || token === "ambiguous") {
    throw new Error(`no one launch is bound to ${callId}`);
  }
  return { child, said, token, stops };
}

/**
 * How many stop signals the job said it was sent, over its whole life: once it has gone round its loop twice more,
 * any still on its way has been taken; the job is then ended by the test, and everything it said is read to its end.
 */
async function signalsOf(stopping: Stopping): Promise<number> {
  await stopping.said.settled();
  ownGroup(process, stopping.child)();
  return (await stopping.said.rest()).split("\n").filter((line) => line === "term").length;
}

test("a stop leaves its mark as sent, and a stop asked of another connection of the same folder sends no second signal", async () => {
  await inScene(PLAIN, async (scene) => {
    const stopping = await counting(scene, "call-marked");
    const first = stopping.stops();
    expect((await stopNamed(first, "call-marked")).outcome).toBe("pending");
    expect(await Bun.file(`${scene.witness.dir}/signalled/${stopping.token}`).text()).toBe("sent\n");
    first.close();
    const second = stopping.stops();
    expect((await stopNamed(second, "call-marked")).outcome).toBe("pending");
    expect(isProcessRunning(stopping.child.pid)).toBe(true);
    expect(await signalsOf(stopping)).toBe(1);
    second.close();
  });
});

test("an intent left by a translator that ended before it said the signal was sent is never followed by a signal, and is never taken for one sent: the stop is uncertain", async () => {
  await inScene(PLAIN, async (scene) => {
    const stopping = await counting(scene, "call-intent");
    const mark = `${scene.witness.dir}/signalled/${stopping.token}`;
    await Bun.write(mark, "intent\n");
    await Bun.$`chmod ${OWNER_ONLY} ${mark}`.quiet();
    const lines: string[] = [];
    const stops = stopping.stops(lines);
    // Whether the signal went out before that translator ended, nothing says: none is sent, and none is claimed.
    expect((await stopNamed(stops, "call-intent")).outcome).toBe("uncertain");
    expect((await stopNamed(stops, "call-intent")).outcome).toBe("uncertain");
    expect(isProcessRunning(stopping.child.pid)).toBe(true);
    expect(await Bun.file(mark).text()).toBe("intent\n");
    expect(lines.join("\n")).toContain("an earlier stop of it may have been sent");
    expect(await signalsOf(stopping)).toBe(0);
    stops.close();
  });
});

test("a command whose earlier stop is uncertain and which is gone when Stop is pressed is said to be no longer running, not stopped", async () => {
  await inScene(PLAIN, async (scene) => {
    const stopping = await counting(scene, "call-intent-gone");
    await Bun.write(`${scene.witness.dir}/signalled/${stopping.token}`, "intent\n");
    const first = stopping.stops();
    const asked = await stopNamed(first, "call-intent-gone");
    if (asked.outcome !== "uncertain") {
      throw new Error(`the stop was ${asked.outcome}, not uncertain`);
    }
    // It ends, by the test's hand: the watch the uncertain stop left sees it, and no later stop calls it stopped.
    ownGroup(process, stopping.child)();
    await stopping.child.exited;
    expect(await asked.ended).toBe(true);
    expect(await stopNamed(first, "call-intent-gone")).toEqual({ outcome: "none" });
    first.close();
  });
});

test("a mark that cannot be read is not taken for none, nor for a signal sent: the stop is uncertain", async () => {
  await inScene(PLAIN, async (scene) => {
    const stopping = await counting(scene, "call-unread-mark");
    // A folder where the mark's file should be: it is there, and says nothing.
    await Bun.write(`${scene.witness.dir}/signalled/${stopping.token}/held`, "");
    const lines: string[] = [];
    const stops = stopping.stops(lines);
    expect((await stopNamed(stops, "call-unread-mark")).outcome).toBe("uncertain");
    expect(isProcessRunning(stopping.child.pid)).toBe(true);
    expect(await signalsOf(stopping)).toBe(0);
    expect(lines).toEqual([
      expect.stringContaining("mark could not be read"),
      expect.stringContaining("an earlier stop of it may have been sent"),
    ]);
    stops.close();
  });
});

test("a stop that cannot first be written down sends nothing", async () => {
  await inScene(PLAIN, async (scene) => {
    const stopping = await counting(scene, "call-unwritten");
    // A file where the marks' folder should be: no mark can be written beside it.
    await Bun.write(`${scene.witness.dir}/signalled`, "");
    const lines: string[] = [];
    const stops = stopping.stops(lines);
    expect(await stopNamed(stops, "call-unwritten")).toEqual({ outcome: "unverified" });
    expect(isProcessRunning(stopping.child.pid)).toBe(true);
    expect(await signalsOf(stopping)).toBe(0);
    expect(lines.join("\n")).toContain("could not be recorded first");
    stops.close();
  });
});

test("a stop's mark moved aside after its signal was sent is lost history, not a launch never signalled: a stop asked of another connection of the folder is uncertain, and the command is signalled once in all", async () => {
  await inScene(PLAIN, async (scene) => {
    const stopping = await counting(scene, "call-lost-mark");
    const mark = `${scene.witness.dir}/signalled/${stopping.token}`;
    const first = stopping.stops();
    expect((await stopNamed(first, "call-lost-mark")).outcome).toBe("pending");
    expect(await Bun.file(mark).text()).toBe("sent\n");
    first.close();
    // Only the mark goes: the launch's own record, and everything else of the folder, is where it was.
    await Bun.$`mv ${mark} ${scene.witness.dir}/mark-moved-aside`.quiet();
    const lines: string[] = [];
    const second = stopping.stops(lines);
    expect((await stopNamed(second, "call-lost-mark")).outcome).toBe("uncertain");
    expect((await stopNamed(second, "call-lost-mark")).outcome).toBe("uncertain");
    expect(isProcessRunning(stopping.child.pid)).toBe(true);
    expect(await Bun.file(mark).exists()).toBe(false);
    expect(lines.join("\n")).toContain("what was done to it is not known");
    expect(lines.join("\n")).toContain("an earlier stop of it may have been sent");
    expect(await signalsOf(stopping)).toBe(1);
    second.close();
  });
});

test("a launch has, from its announcement, the record that no stop was begun on it, which gives place to the mark when one is: with that record gone and no mark, the stop is uncertain and sends nothing", async () => {
  await inScene(PLAIN, async (scene) => {
    const kept = await counting(scene, "call-recorded");
    const lost = await counting(scene, "call-unrecorded");
    const recordOf = (token: string): string => `${scene.witness.dir}/unsignalled/${token}`;
    expect(await Bun.file(recordOf(kept.token)).exists()).toBe(true);
    expect(await Bun.file(recordOf(lost.token)).exists()).toBe(true);
    await Bun.$`rm ${recordOf(lost.token)}`.quiet();

    const stops = kept.stops();
    // The one whose record is there is signalled, once, and its record gives place to the mark.
    expect((await stopNamed(stops, "call-recorded")).outcome).toBe("pending");
    expect(await Bun.file(recordOf(kept.token)).exists()).toBe(false);
    expect(await Bun.file(`${scene.witness.dir}/signalled/${kept.token}`).text()).toBe("sent\n");
    // The one whose record is gone may have been signalled before, for all the folder says: it is sent nothing.
    expect((await stopNamed(stops, "call-unrecorded")).outcome).toBe("uncertain");
    expect(await Bun.file(`${scene.witness.dir}/signalled/${lost.token}`).exists()).toBe(false);
    expect(await signalsOf(kept)).toBe(1);
    expect(await signalsOf(lost)).toBe(0);
    stops.close();
  });
});

test("an intent taken back, for a signal that was verifiably never delivered, leaves the launch as one no stop was begun on, which a later stop signals once", async () => {
  await inScene(PLAIN, async (scene) => {
    const stopping = await counting(scene, "call-taken-back");
    const place = { witnessDir: scene.witness.dir };
    expect(markOf(place, stopping.token)).toBe("none");
    expect(noteIntent(place, stopping.token)).toBe(true);
    expect(markOf(place, stopping.token)).toBe("uncertain");
    forgetIntent(place, stopping.token);
    expect(markOf(place, stopping.token)).toBe("none");
    expect(await Bun.file(`${scene.witness.dir}/signalled/${stopping.token}`).exists()).toBe(false);

    const stops = stopping.stops();
    expect((await stopNamed(stops, "call-taken-back")).outcome).toBe("pending");
    expect(await signalsOf(stopping)).toBe(1);
    stops.close();
  });
});

test("a mark that says a signal was sent, beside the record that no stop was begun, says two things of one launch: a stop of it sends nothing and claims no signal, on any asking", async () => {
  await inScene(PLAIN, async (scene) => {
    const stopping = await counting(scene, "call-both");
    const mark = `${scene.witness.dir}/signalled/${stopping.token}`;
    const record = `${scene.witness.dir}/unsignalled/${stopping.token}`;
    // No stop was asked of it: its record is where its announcement put it, and the mark is one no stop left.
    run("mkdir", "-p", "-m", "700", `${scene.witness.dir}/signalled`);
    await Bun.write(mark, "sent\n");
    run("chmod", OWNER_ONLY, mark);
    const lines: string[] = [];
    const stops = stopping.stops(lines);
    const asked = (await stopNamed(stops, "call-both")).outcome;
    const again = (await stopNamed(stops, "call-both")).outcome;
    const another = stopping.stops();
    const elsewhere = (await stopNamed(another, "call-both")).outcome;
    const left = { mark: await Bun.file(mark).text(), isRecorded: await Bun.file(record).exists() };
    // A stop that joined one already sent would answer `pending`, and the command's later end would be that stop's.
    expect({ asked, again, elsewhere, signals: await signalsOf(stopping) }).toEqual({
      asked: "uncertain",
      again: "uncertain",
      elsewhere: "uncertain",
      signals: 0,
    });
    expect(left).toEqual({ mark: "sent\n", isRecorded: true });
    expect(lines.join("\n")).toContain("both a stop's mark that its signal was sent and its record");
    stops.close();
    another.close();
  });
});

test("a launch announced with no record that no stop was begun has, once stopped, its mark alone: another connection of the folder reads it as a signal sent, joins that stop and sends nothing more", async () => {
  await inScene(PLAIN, async (scene) => {
    await Bun.$`rmdir ${scene.witness.dir}/unsignalled`.quiet();
    const stopping = await counting(scene, "call-earlier-token");
    const first = stopping.stops();
    expect((await stopNamed(first, "call-earlier-token")).outcome).toBe("pending");
    first.close();
    expect(await Bun.file(`${scene.witness.dir}/signalled/${stopping.token}`).text()).toBe("sent\n");
    expect(await Bun.file(`${scene.witness.dir}/unsignalled/${stopping.token}`).exists()).toBe(false);
    const second = stopping.stops();
    expect((await stopNamed(second, "call-earlier-token")).outcome).toBe("pending");
    expect(await signalsOf(stopping)).toBe(1);
    second.close();
  });
});

/** What the folder of a launch whose hook made no record of no stop is like when a stop is asked of it. */
const UNRECORDED = [
  {
    folder: "has no place for such a record, as one an earlier translator made has none",
    isPlaceThere: false,
  },
  { folder: "has the place for one, in which a hook older than the record made none", isPlaceThere: true },
] as const;

test.each(UNRECORDED)(
  "a launch announced with no record that no stop was begun, in a folder that $folder, never had one to lose: with no mark it is one no stop was begun on, as it was before there was such a record, and a stop signals it once",
  async ({ isPlaceThere }) => {
    await inScene(PLAIN, async (scene) => {
      const place = `${scene.witness.dir}/unsignalled`;
      await Bun.$`rmdir ${place}`.quiet();
      const stopping = await counting(scene, "call-unrecorded-ever");
      if (isPlaceThere) {
        run("mkdir", "-m", "700", place);
      }
      const stops = stopping.stops();
      expect((await stopNamed(stops, "call-unrecorded-ever")).outcome).toBe("pending");
      expect(await Bun.file(`${scene.witness.dir}/signalled/${stopping.token}`).text()).toBe("sent\n");
      // What was done to it is recorded from here on as for any launch: asked again, it is sent nothing more.
      expect((await stopNamed(stops, "call-unrecorded-ever")).outcome).toBe("pending");
      expect(await signalsOf(stopping)).toBe(1);
      stops.close();
    });
  },
);
