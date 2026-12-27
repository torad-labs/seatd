import { afterAll, expect, test } from "bun:test";
import { run } from "./_acp-carried-scene.ts";
import { signalsHeard } from "./_acp-counting-job.ts";
import { stopNamed } from "./_acp-launch-stops-scene.ts";
import { inScene, isProcessRunning, ownGroup } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { counting, type Stopping } from "./_acp-stopping-job.ts";
import { forgetIntent, markOf, noteIntent } from "./acp-command-stop-markers.adapter.ts";

/*
 * A press of Stop sends a command its signal at most once, whichever connection or translator is asked: what a stop
 * did is read from the launch's own folder. Only the signal a person chose (`again`) is sent after it. A stop of which the folder does not say that its signal was sent is uncertain:
 * it is neither sent again nor claimed. And that no stop was begun is read from the folder too, by the record the
 * launch's announcement made: a launch whose mark is missing, and which has no such record, has lost what was done
 * to it, and is sent nothing. So has one whose mark says a signal was sent while that record is still there: no stop
 * leaves the two together. Real jobs that say each signal they are sent, and the real process table.
 */

afterAll(endOwned);

const PLAIN = { isScheduleDenied: false };
const OWNER_ONLY = "600";

/**
 * How many stop signals the job said it was sent before the test's marker (`signalsHeard`), asked once the last stop
 * was answered; the job is then ended by the test.
 */
async function signalsOf(stopping: Stopping): Promise<number> {
  const signals = await signalsHeard(stopping.said, stopping.probe);
  ownGroup(process, stopping.child)();
  return signals;
}

test("an intent left by a translator that ended before it said the signal was sent is never followed by a signal, and is never taken for one sent: the stop is uncertain", async () => {
  await inScene(PLAIN, async (scene) => {
    const stopping = await counting(scene, "call-intent");
    const mark = `${scene.witness.dir}/signalled/${stopping.token}`;
    await Bun.write(mark, "intent\n");
    await Bun.$`chmod ${OWNER_ONLY} ${mark}`.quiet();
    const lines: string[] = [];
    const stops = stopping.stops(lines);
    // Whether the signal went out before that translator ended, nothing says: none is sent, and none is claimed.
    const asked = await stopNamed(stops, "call-intent");
    if (asked.outcome !== "uncertain") {
      throw new Error(`the stop was ${asked.outcome}, not uncertain`);
    }
    expect((await stopNamed(stops, "call-intent")).outcome).toBe("uncertain");
    expect(isProcessRunning(stopping.child.pid)).toBe(true);
    expect(await Bun.file(mark).text()).toBe("intent\n");
    expect(lines.join("\n")).toContain("an earlier stop of it may have been sent");
    expect(await signalsOf(stopping)).toBe(0);
    // Once the probe ends the command, the watch sees its exit but cannot credit the uncertain stop.
    await stopping.child.exited;
    expect(await asked.ended).toBe(true);
    expect(await stopNamed(stops, "call-intent")).toEqual({ outcome: "none" });
    stops.close();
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

test("a stop that cannot be written down is made all the same: the command is signalled once on this connection, and the log says that a later one will not know", async () => {
  await inScene(PLAIN, async (scene) => {
    const stopping = await counting(scene, "call-unwritten");
    // A file where the marks' folder should be: no mark can be written beside it.
    await Bun.write(`${scene.witness.dir}/signalled`, "");
    const lines: string[] = [];
    const stops = stopping.stops(lines);
    expect(await stopNamed(stops, "call-unwritten")).toMatchObject({ outcome: "pending", isEarlier: false });
    expect(await stopNamed(stops, "call-unwritten")).toMatchObject({ outcome: "pending", isEarlier: true });
    expect(isProcessRunning(stopping.child.pid)).toBe(true);
    expect(await signalsOf(stopping)).toBe(1);
    expect(lines.join("\n")).toContain("a later stop will not know that this one was made");
    stops.close();
  });
});

test("what the person chose is sent to a command that may have been signalled before, each time they choose it, and to its group alone", async () => {
  await inScene(PLAIN, async (scene) => {
    const stopping = await counting(scene, "call-chosen");
    const beside = await counting(scene, "call-beside");
    const mark = `${scene.witness.dir}/signalled/${stopping.token}`;
    await Bun.write(mark, "intent\n");
    await Bun.$`chmod ${OWNER_ONLY} ${mark}`.quiet();
    const stops = stopping.stops();
    const target = { taskId: "call-chosen", token: stopping.token };
    expect(await stops.stopCommand({ ...target, again: "SIGTERM" })).toMatchObject({ outcome: "pending" });
    // From here on the signal is known to have been sent, so the command's end is this stop's.
    expect(await Bun.file(mark).text()).toBe("sent\n");
    // A shell may coalesce pending SIGTERMs before its trap runs. Observe the first delivery before
    // pressing again. The final count still has to be exactly two on this group and zero on its neighbor.
    await stopping.said.until("term");
    const second = await stops.stopCommand({ ...target, again: "SIGTERM" });
    if (second.outcome !== "pending") {
      throw new Error(`the second stop was ${second.outcome}, not pending`);
    }
    expect(await signalsOf(stopping)).toBe(2);
    // The whole group, since what the shell started may outlive it for a moment.
    expect(await second.ended).toBe(true);
    // A choice that lands late, on a command that has ended by then, reaches nothing.
    expect(await stops.stopCommand({ ...target, again: "SIGKILL" })).toEqual({ outcome: "none" });
    expect(isProcessRunning(beside.child.pid)).toBe(true);
    expect(await signalsOf(beside)).toBe(0);
    stops.close();
  });
});

/** What is lost of a launch's folder after a stop signalled its command, and what a later stop says of it. */
const LOST = [
  {
    lost: "its mark moved aside, all else of the folder where it was",
    said: ["what was done to it is not known", "an earlier stop of it may have been sent"],
    lose: async (dir: string, token: string): Promise<void> => {
      await Bun.$`mv ${dir}/signalled/${token} ${dir}/mark-moved-aside`.quiet();
    },
  },
  {
    lost: "the folder put back whole as it was before the stop: the record that no stop was begun back, and no mark",
    said: ["what was done to it was lost"],
    lose: async (dir: string, token: string): Promise<void> => {
      await Bun.$`rm ${dir}/signalled/${token}`.quiet();
      await Bun.write(`${dir}/unsignalled/${token}`, "");
      await Bun.$`chmod ${OWNER_ONLY} ${dir}/unsignalled/${token}`.quiet();
    },
  },
] as const;

test.each(LOST)(
  "a stop's history lost after its signal was sent, by $lost, is not a launch never signalled: a stop asked of another connection of the folder is uncertain, and the command is signalled once in all",
  async ({ said, lose }) => {
    await inScene(PLAIN, async (scene) => {
      const stopping = await counting(scene, "call-lost-mark");
      const mark = `${scene.witness.dir}/signalled/${stopping.token}`;
      const first = stopping.stops();
      expect((await stopNamed(first, "call-lost-mark")).outcome).toBe("pending");
      expect(await Bun.file(mark).text()).toBe("sent\n");
      first.close();
      await lose(scene.witness.dir, stopping.token);
      const lines: string[] = [];
      const second = stopping.stops(lines);
      expect((await stopNamed(second, "call-lost-mark")).outcome).toBe("uncertain");
      expect((await stopNamed(second, "call-lost-mark")).outcome).toBe("uncertain");
      expect(isProcessRunning(stopping.child.pid)).toBe(true);
      expect(await Bun.file(mark).exists()).toBe(false);
      for (const line of said) {
        expect(lines.join("\n")).toContain(line);
      }
      expect(await signalsOf(stopping)).toBe(1);
      second.close();
    });
  },
);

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
    stops.close();
    const reopened = kept.stops();
    expect((await stopNamed(reopened, "call-recorded")).outcome).toBe("pending");
    expect(isProcessRunning(kept.child.pid)).toBe(true);
    expect(await signalsOf(kept)).toBe(1);
    expect(await signalsOf(lost)).toBe(0);
    reopened.close();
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

/** What the folder of a launch whose hook made no record of no stop is like when a stop is asked of it. */
const UNRECORDED = [
  {
    folder: "has no place for such a record, as one an earlier translator made has none",
    isPlaceThere: false,
    replays: ["pending"],
  },
  {
    folder: "has the place for one, in which a hook older than the record made none",
    isPlaceThere: true,
    replays: ["pending"],
  },
  { folder: "has no unsignalled directory and hands off immediately", isPlaceThere: false, replays: [] },
] as const;

test.each(UNRECORDED)(
  "a legacy launch in a folder that $folder is signalled once, even on replay and a new connection",
  async ({ isPlaceThere, replays }) => {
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
      // Replay on this connection and then across handoff.
      for (const expected of replays) {
        expect((await stopNamed(stops, "call-unrecorded-ever")).outcome).toBe(expected);
      }
      stops.close();
      expect(await Bun.file(`${scene.witness.dir}/signalled/${stopping.token}`).text()).toBe("sent\n");
      expect(await Bun.file(`${place}/${stopping.token}`).exists()).toBe(false);
      const reopened = stopping.stops();
      expect((await stopNamed(reopened, "call-unrecorded-ever")).outcome).toBe("pending");
      expect(await signalsOf(stopping)).toBe(1);
      reopened.close();
    });
  },
);
