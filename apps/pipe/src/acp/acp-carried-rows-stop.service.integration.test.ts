import { afterAll, expect, test } from "bun:test";
import {
  CARRIED_TEST_MS,
  endsOf,
  listedNow,
  lose,
  lostWithCommand,
  reopened,
  saidOf,
  shownTimes,
} from "./_acp-carried-rows-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import { inReconnectScene } from "./_acp-reconnect-scene.ts";
import { cameTo } from "./_acp-stop-outcome.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * What a Stop of a carried row says and writes down, through the real session, witnesses, hook, shims and shells
 * (`_acp-carried-rows-scene.ts`): the log names the connection the row's command was started on, not the one that
 * happens to be open; and a row whose end its record no longer bears out is told nothing more once its Stop has
 * answered for that end.
 */

afterAll(endOwned);

const ONCE_MORE = 2;
/** How long a row's watch has run once its looks are as far apart as they grow, and its next look is not yet due. */
const LOOKS_AT_LONGEST_MS = 2700;
/** Longer than a watch leaves between two looks: what its next look makes of the row has been drawn. */
const PAST_A_LOOK_MS = 2500;
/** An owner record no translator wrote. */
const NO_OWNER = "{}";

/**
 * Ends at its first stop signal, and as it ends leaves its folder's owner record one no translator wrote: once its
 * Stop has signalled it, and before the Stop sees it gone, the folder stops bearing out the end of its row.
 */
function endsUnownedIn(witness: LaunchWitness): string {
  const owner = `${witness.dir}/owner.json`;
  return [
    `trap 'printf "${NO_OWNER}" > "${owner}"; trap - TERM; kill -TERM $$' TERM`,
    "echo ready",
    "while :; do sleep 0.05; done",
  ].join("; ");
}

test(
  "the log of a Stop of a carried row names the connection the row's command was started on, not the one open now",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shell, row } = await lostWithCommand(scene, started);
        await lose(scene, old);
        const next = await reopened(scene);
        await waitUntil(() => shownTimes(scene, row) === ONCE_MORE, "the row shown again");
        expect(next.generation).not.toBe(old.generation);

        expect(await scene.stop(row, "stop-carried")).toMatchObject(cameTo("stopped"));
        await shell.exited;
        const answered = scene.logs.filter(
          (line) => line.includes("stop_task answered") && line.includes("request=stop-carried"),
        );
        expect(answered).toHaveLength(1);
        expect(answered[0]).toContain(`generation=${old.generation} `);
        expect(answered[0]).toContain("owner=command outcome=stopped reply=ok");
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test(
  "a Stop that saw its carried command end answers that it stopped it, and when the row's record no longer lets the row end, the row's own watch seeing that end later adds nothing",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        const { old, shell, row } = await lostWithCommand(scene, started, { commandIn: endsUnownedIn });
        await lose(scene, old);
        await reopened(scene);
        await waitUntil(() => shownTimes(scene, row) === ONCE_MORE, "the row shown again");
        // The row's watch was begun when it was drawn, and by now looks only now and then: the Stop sees the end first.
        await Bun.sleep(LOOKS_AT_LONGEST_MS);
        const said = saidOf(scene, row);

        expect(await scene.stop(row, "stop-unowned")).toMatchObject(cameTo("stopped"));
        await shell.exited;
        expect(shell.signalCode).toBe("SIGTERM");
        // Its folder no longer bears out the row's end: the row is told none, and is listed again.
        expect(await Bun.file(`${old.dir}/owner.json`).text()).toBe(NO_OWNER);
        expect(endsOf(scene, row)).toEqual([]);
        expect(listedNow(scene)).toContain(row);

        // The watch's next look sees the end the Stop answered for, and says nothing of it.
        await Bun.sleep(PAST_A_LOOK_MS);
        expect(saidOf(scene, row)).toEqual(said);
        expect(endsOf(scene, row)).toEqual([]);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);
