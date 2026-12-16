import { afterAll, expect, test } from "bun:test";
import { hostProcesses } from "../composition/platform.ts";
import { stopNamed, stopsUnder, tokenNamed, watchNamed } from "./_acp-launch-stops-scene.ts";
import { heard, inScene, isProcessRunning, launchCall, ownGroup } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";

/*
 * A launch's record that cannot be read as this user's private record tells of no launch. A Stop of its command is
 * answered, as a command that is not identified, and is not left to fail; a watch of it is begun on nothing; and
 * nothing is signalled. With the record as it was written again, the same Stop signals the command, once. Real jobs
 * that say each signal they are sent, and the real file system.
 */

afterAll(endOwned);

const PLAIN = { isScheduleDenied: false };
const CALL = "call-unread-record";
/** A stop given this long answers a command that does not end as still running, at once. */
const AT_ONCE_MS = 20;
/** Long enough for a signal that was sent to have been said by the job. */
const SETTLE_MS = 300;
const OWNER_ONLY = "600";
const GROUP_READABLE = "640";
/** Says each stop signal it is sent, and goes on. */
const COUNTING = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done";

/** What stands where a launch's record is read, in place of the record as it was written. */
interface StandIn {
  readonly label: string;
  put(record: string, aside: string): Promise<void>;
  /** The record as it was written, where it was. */
  restore(record: string, aside: string): Promise<void>;
}

const STAND_INS: readonly StandIn[] = [
  {
    label: "its group can read",
    put: async (record: string): Promise<void> => {
      await Bun.$`chmod ${GROUP_READABLE} ${record}`.quiet();
    },
    restore: async (record: string): Promise<void> => {
      await Bun.$`chmod ${OWNER_ONLY} ${record}`.quiet();
    },
  },
  {
    label: "is a link to the record, which lies elsewhere",
    put: async (record: string, aside: string): Promise<void> => {
      await Bun.$`mv ${record} ${aside}`.quiet();
      await Bun.$`ln -s ${aside} ${record}`.quiet();
    },
    restore: async (record: string, aside: string): Promise<void> => {
      await Bun.$`mv -f ${aside} ${record}`.quiet();
    },
  },
];

test.each(STAND_INS)(
  "a Stop of a command whose launch record $label is answered that the command is not identified, starts no watch and sends nothing; with the record as written again, it signals the command once",
  async (standIn) => {
    await inScene(PLAIN, async (scene) => {
      const child = await launchCall(scene, { callId: CALL, command: COUNTING });
      const said = heard(child);
      await said.until("ready");
      const lines: string[] = [];
      const stops = stopsUnder({
        witnessDir: scene.witness.dir,
        facts: hostProcesses,
        observeMs: AT_ONCE_MS,
        log: (line: string): void => {
          lines.push(line);
        },
      });
      const token = tokenNamed(stops, CALL);
      if (token === undefined || token === "ambiguous") {
        throw new Error(`no one launch is bound to ${CALL}`);
      }
      const record = `${scene.witness.dir}/launches/${token}`;
      const aside = `${scene.witness.dir}/record-aside`;

      await standIn.put(record, aside);
      const refused = await stopNamed(stops, CALL);
      const watched = watchNamed(stops, CALL);
      await standIn.restore(record, aside);
      const asked = await stopNamed(stops, CALL);
      await Bun.sleep(SETTLE_MS);
      const isRunning = isProcessRunning(child.pid);
      ownGroup(process, child)();
      const signals = (await said.rest()).split("\n").filter((line) => line === "term").length;
      stops.close();

      // Two stops were asked and one signal was sent: the one asked while the record could not be read sent none.
      expect({ refused, watched, asked: asked.outcome, isRunning, signals }).toEqual({
        refused: { outcome: "unidentified" },
        watched: undefined,
        asked: "pending",
        isRunning: true,
        signals: 1,
      });
      expect(lines).toContainEqual(expect.stringContaining("its launch record could not be read"));
    });
  },
);
