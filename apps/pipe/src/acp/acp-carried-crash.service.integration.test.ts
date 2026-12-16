import { afterAll, expect, test } from "bun:test";
import { translatorProcessIn } from "./_acp-carried-process-scene.ts";
import { CARRIED_TEST_MS, endsOf, listedNow, saidOf } from "./_acp-carried-rows-scene.ts";
import { SERVE, serve } from "./_acp-carried-scene.ts";
import { heard, isProcessRunning, ownGroup } from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import { SCENE_SESSION } from "./_acp-reconnect-connections.ts";
import { inReconnectScene } from "./_acp-reconnect-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import { recordField } from "./acp-json.policy.ts";

/*
 * A translator that dies in the middle of a Stop, and the one that takes its folder over. The first is a process of
 * its own that is killed where the stop's signal is handed to the system: after it wrote that it was about to signal,
 * and either before the signal was sent or after it and before it wrote that it was. What it left says only that a
 * signal may have been sent. The translator that resumes the session, with a session of its own, is asked to stop
 * the row again: it sends nothing, says that it is not known whether the signal was sent, and never calls the command
 * stopped; once the command is seen gone its row says that it no longer runs and that its outcome was not reported.
 * The shells are real and say each stop signal they are sent.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
/** Says each stop signal it is sent, and goes on. */
const COUNTING = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done";
/** Long enough for a signal that was sent to have been heard. */
const SETTLE_MS = 300;
const TERM_HEARD = /term/gu;
const UNCERTAIN =
  "stop_task: an earlier stop of this command was begun and it is not known whether SIGTERM was sent, " +
  "so it was not sent again; the command stays listed until it ends, and seatd-pipe does not force it";
const NOT_RUNNING = "stop_task: the command is no longer running";
const GONE = "No longer running; its outcome was not reported.";

test.each([
  { label: "before the signal is sent", dieAt: "beforeSignal", signals: 0 },
  { label: "after the signal is sent", dieAt: "afterSignal", signals: 1 },
] as const)(
  "a translator killed in a Stop $label leaves a command that is not signalled again: its successor's Stop says the signal is not known to have been sent, the row stays listed, and once the command is gone it is told no terminal status",
  async ({ dieAt, signals }) => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const earlier = translatorProcessIn(scene.root, { ends: started, session: SCENE_SESSION });
        const witness = await earlier.connect();
        const shell = await serve(started, witness, { callId: "call-a", rowId: ROW, command: COUNTING });
        started.push(ownGroup(process, shell));
        const said = heard(shell);
        witness.close();
        await earlier.dieStopping(ROW, dieAt);

        const resumed = await scene.resumed();
        for (const requestId of ["after-the-crash", "again"]) {
          const reply = await resumed.stop(ROW, requestId);
          expect(recordField(reply, "response")).toMatchObject({ subtype: "error", error: UNCERTAIN });
          expect(listedNow(resumed)).toContain(ROW);
        }
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(shell.pid)).toBe(true);
        expect(endsOf(resumed, ROW)).toEqual([]);
        expect(saidOf(resumed, ROW)).toEqual([]);

        // The command ends by the test's own hand: seen gone, it is said to run no longer, and nothing of how.
        shell.kill("SIGKILL");
        await shell.exited;
        await waitUntil(() => saidOf(resumed, ROW).length > 0, "the row to say it no longer runs");
        expect(saidOf(resumed, ROW)).toEqual([GONE]);
        expect(endsOf(resumed, ROW)).toEqual([]);
        expect(listedNow(resumed)).not.toContain(ROW);
        // Sent at most once, by the translator that died: none of its successor's stops sent another.
        expect((await said.rest()).match(TERM_HEARD) ?? []).toHaveLength(signals);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test(
  "a translator killed in a Stop after the signal was sent, of a command the signal ended: its successor never calls the command stopped, and says that it no longer runs and that its outcome was not reported",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const earlier = translatorProcessIn(scene.root, { ends: started, session: SCENE_SESSION });
        const witness = await earlier.connect();
        const shell = await serve(started, witness, { callId: "call-a", rowId: ROW, command: SERVE });
        witness.close();
        await earlier.dieStopping(ROW, "afterSignal");
        await shell.exited;
        expect(shell.signalCode).toBe("SIGTERM");

        const resumed = await scene.resumed();
        const reply = await resumed.stop(ROW, "after-the-crash");
        expect(recordField(reply, "response")).toMatchObject({ subtype: "error", error: NOT_RUNNING });
        expect(saidOf(resumed, ROW)).toEqual([GONE]);
        expect(endsOf(resumed, ROW)).toEqual([]);
        expect(listedNow(resumed)).not.toContain(ROW);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);
