import { expect, test } from "bun:test";
import { isInSeatdNamespace } from "@seatd/protocol/seatd-environment";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { readTextSync } from "../adapters/host-files/check-files.adapter.ts";
import type { DeleteWay } from "./_check-agy-scene.ts";
import {
  conversationOf,
  exitWithin,
  type ForgetScene,
  inFolder,
  linesOf,
  lockOf,
  forgetScene as sceneOf,
  startCheck,
  storeOf,
  until,
} from "./_check-run-scene.ts";

/*
 * A check run that is not kept, started from source, against a scripted agy that opens a conversation in a store of
 * its own (`_check-run-scene.ts`). The scripted agent is the edge; the translator, the recorder and the check are this build's own. This
 * protects that the check writes nothing in the agent's store, asks the agent's own delete for the one conversation
 * it created, by its id, and records it, the delete given none of seatd's variables of a seat the check was run from;
 * that a stop signal while the delete runs still writes the record and gives the lock back; that a second one ends
 * the run at once, with one delete asked, the lock given back and the record saying the conversation may still be
 * there; and that a delete that hangs while a process it left holds its output ends at its bound, the lock given back.
 */

const TEST_MS = 90_000;
const INTERRUPTED_EXIT = 130;
/** How long the scripted agent's delete takes: a moment, long enough for a signal to arrive in it, or far longer. */
const QUICK_DELETE_MS = 100;
const DELETE_MS = 1500;
const LONG_DELETE_MS = 30_000;
/** The delete's bound in the run whose delete hangs. */
const HANG_FORGET_MS = 2000;
/** How soon a run must end once its end is due; far short of a hung delete, or a hold on its pipes. */
const ENDS_WITHIN_MS = 10_000;
const WAIT_MS = 60_000;

const QUICK: DeleteWay = { deleteMs: QUICK_DELETE_MS, isHanging: false };

/** The scene of a run whose agent deletes `way`, on this Bun. */
function forgetScene(
  folder: string,
  input: { readonly way: DeleteWay; readonly forgetMs: number | undefined },
): Promise<ForgetScene> {
  return sceneOf(folder, { ...input, bun: process.execPath });
}

test(
  "a run that is not kept changes nothing in the agent's store but through the agent's own delete of its conversation",
  () =>
    inFolder("seatd-check-forget-test-", async (folder) => {
      const scene = await forgetScene(folder, { way: QUICK, forgetMs: undefined });
      await startCheck(folder, scene).exited;

      expect(linesOf(scene.asked)).toEqual([["conversations", "clean", "--yes", scene.id]]);
      expect(conversationOf(scene)).toEqual({ id: scene.id, isRemoved: true, reason: undefined });
      expect(storeOf(scene.store)).toEqual(scene.before);
    }),
  TEST_MS,
);

test(
  "a check run from a seat starts the agent's delete with none of seatd's variables, the seat's token among them",
  () =>
    inFolder("seatd-check-forget-env-test-", async (folder) => {
      const scene = await forgetScene(folder, { way: QUICK, forgetMs: undefined });
      const seat: readonly (readonly [string, string])[] = [
        [SEATD_VARIABLE.seat.current, "person-seat"],
        [SEATD_VARIABLE.seatToken.current, "person-token"],
        [SEATD_VARIABLE.seatToken.former[0], "person-token"],
      ];
      await startCheck(folder, scene, seat).exited;
      const names = linesOf(scene.envs).flat();

      expect(linesOf(scene.asked)).toEqual([["conversations", "clean", "--yes", scene.id]]);
      expect(names).toContain("PATH");
      expect(names.filter((name) => typeof name !== "string" || isInSeatdNamespace(name))).toEqual([]);
    }),
  TEST_MS,
);

test(
  "a stop signal while the agent's delete runs lets it finish and still writes the run's record",
  () =>
    inFolder("seatd-check-signal-test-", async (folder) => {
      const scene = await forgetScene(folder, {
        way: { deleteMs: DELETE_MS, isHanging: false },
        forgetMs: undefined,
      });
      const check = startCheck(folder, scene);
      const isAsked = await until(() => linesOf(scene.asked).length > 0, Date.now() + WAIT_MS);
      check.kill("SIGTERM");

      expect({ isAsked, code: await check.exited }).toEqual({ isAsked: true, code: INTERRUPTED_EXIT });
      expect(lockOf(scene)).toBeUndefined();
      expect(linesOf(scene.asked)).toEqual([["conversations", "clean", "--yes", scene.id]]);
      expect(conversationOf(scene)).toEqual({ id: scene.id, isRemoved: true, reason: undefined });
    }),
  TEST_MS,
);

test(
  "a second stop signal while the agent's delete runs ends the run at once, recording the conversation as maybe kept",
  () =>
    inFolder("seatd-check-forced-test-", async (folder) => {
      const scene = await forgetScene(folder, {
        way: { deleteMs: LONG_DELETE_MS, isHanging: false },
        forgetMs: undefined,
      });
      const check = startCheck(folder, scene);
      const isAsked = await until(() => linesOf(scene.asked).length > 0, Date.now() + WAIT_MS);
      check.kill("SIGTERM");
      // Sent once the run says it took the first: two signals the system still holds reach it as one.
      const isHeard = await until(
        () => (readTextSync(scene.stderr) ?? "").includes("a second stop signal ends it at once"),
        Date.now() + WAIT_MS,
      );
      check.kill("SIGTERM");

      expect({ isAsked, isHeard, code: await exitWithin(check, ENDS_WITHIN_MS) }).toEqual({
        isAsked: true,
        isHeard: true,
        code: INTERRUPTED_EXIT,
      });
      expect(lockOf(scene)).toBeUndefined();
      expect(linesOf(scene.asked)).toEqual([["conversations", "clean", "--yes", scene.id]]);
      expect(conversationOf(scene)).toMatchObject({ id: scene.id, isRemoved: false });
      expect(conversationOf(scene)?.reason).toStartWith("a second stop signal ended the run");
    }),
  TEST_MS,
);

test(
  "a delete that hangs while a process it left holds its output ends at its bound, and the run gives its lock back",
  () =>
    inFolder("seatd-check-hung-test-", async (folder) => {
      const scene = await forgetScene(folder, {
        way: { deleteMs: 0, isHanging: true },
        forgetMs: HANG_FORGET_MS,
      });
      try {
        const check = startCheck(folder, scene);
        const isAsked = await until(() => linesOf(scene.asked).length > 0, Date.now() + WAIT_MS);

        expect(isAsked).toBe(true);
        expect(await exitWithin(check, HANG_FORGET_MS + ENDS_WITHIN_MS)).toBeDefined();
        expect(lockOf(scene)).toBeUndefined();
        expect(conversationOf(scene)).toMatchObject({ id: scene.id, isRemoved: false });
        expect(conversationOf(scene)?.reason).toEndWith(
          `conversations clean --yes ${scene.id} did not end within ${String(HANG_FORGET_MS)} ms and was ended`,
        );
      } finally {
        endHolder(scene.holder);
      }
    }),
  TEST_MS,
);

/** Ends the process the hanging delete left holding its output, if it started one. */
function endHolder(file: string): void {
  const pid = Number(readTextSync(file));
  if (Number.isSafeInteger(pid) && pid > 0) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (error: unknown) {
      process.stderr.write(`the holder ${String(pid)} was already gone: ${String(error)}\n`);
    }
  }
}
