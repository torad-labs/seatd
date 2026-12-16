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
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { type End, endEach, endOwned } from "./_acp-owned-processes.ts";
import { inReconnectScene, type ReconnectScene } from "./_acp-reconnect-scene.ts";
import type { Launched } from "./_acp-reconnect-shells.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField } from "./acp-json.policy.ts";

/*
 * What Desktop is told of a command whose row its connection's folder did not record, once that connection is lost:
 * the row was never recoverable, and is not shown as if it were. It stays listed, says that its state is not known,
 * and its Stop is refused with nothing signalled, with no `agy` open and on the next one. Through the real session,
 * drawer, witnesses, hook, shims, folders and a real shell; the record's write is refused by the file system itself,
 * and the lease is withheld as a host with none withholds it.
 */

afterAll(endOwned);

/** Long enough for a signal that was sent to have ended the shell. */
const SETTLE_MS = 400;
const UNVERIFIED = {
  subtype: "error",
  error: "stop_task: seatd-pipe could not verify which processes are this command's, so nothing was stopped",
};
const UNKNOWN = "State unknown: it could not be verified whether this command still runs.";

function errorOf(reply: JsonRecord | undefined): unknown {
  const response = recordField(reply, "response");
  return { subtype: response?.subtype, error: response?.error };
}

/**
 * What Desktop is told of the lost row: by a Stop with no `agy` open, by the next `agy` opening, and by a Stop on
 * that one; and whether its command still runs after both.
 */
async function toldOf(
  scene: ReconnectScene,
  lost: { readonly row: string; readonly shell: Launched },
): Promise<Record<string, unknown>> {
  const { row } = lost;
  const detached = {
    stop: errorOf(await scene.stop(row, "detached")),
    isListed: listedNow(scene).includes(row),
  };
  await reopened(scene);
  await waitUntil(() => saidOf(scene, row).length > 0, "the row to say what is known of it");
  const stop = errorOf(await scene.stop(row, "reopened"));
  await Bun.sleep(SETTLE_MS);
  return {
    detached,
    said: saidOf(scene, row),
    shown: shownTimes(scene, row),
    stop,
    isListed: listedNow(scene).includes(row),
    ends: endsOf(scene, row),
    isRunning: isProcessRunning(lost.shell.pid),
  };
}

/** The row listed and of a state not known throughout, its Stop refused each time, and its command running on. */
const UNRESOLVED: Record<string, unknown> = {
  detached: { stop: UNVERIFIED, isListed: true },
  said: [UNKNOWN],
  shown: 2,
  stop: UNVERIFIED,
  isListed: true,
  ends: [],
  isRunning: true,
};

test(
  "a command whose row's record the file system refused is shown as of a state not known after its agy is lost: its Stop is refused, between connections and on the next, and nothing is signalled",
  async () => {
    await inReconnectScene(async (scene) => {
      const started: End[] = [];
      try {
        // A turn with no command opens the connection, so that its folder is there before any row is shown.
        scene.say("zero");
        await waitUntil(() => scene.emitted.some((line) => line.type === "result"), "the first turn's end");
        const [witness] = scene.witnesses;
        if (witness === undefined) {
          throw new Error("the connection has no witness");
        }
        // Where the folder keeps its rows is now a file: no row's record can be put there.
        await Bun.$`rm -rf ${witness.dir}/rows`.quiet();
        await Bun.write(`${witness.dir}/rows`, "");

        const { old, shell, row } = await lostWithCommand(scene, started);
        await lose(scene, old);

        expect(await toldOf(scene, { row, shell })).toEqual(UNRESOLVED);
        // The folder is kept with the launch it recorded: it is what is left of the command.
        expect(await Bun.file(`${old.dir}/owner.json`).exists()).toBe(true);
      } finally {
        endEach(started);
      }
    });
  },
  CARRIED_TEST_MS,
);

test(
  "a command of a connection whose folder was held by no lease is shown as of a state not known after its agy is lost, though its folder went with the connection: its Stop is refused and nothing is signalled",
  async () => {
    await inReconnectScene(
      async (scene) => {
        const started: End[] = [];
        try {
          const { old, shell, row } = await lostWithCommand(scene, started);
          await lose(scene, old);

          expect(await toldOf(scene, { row, shell })).toEqual(UNRESOLVED);
          const folder = await Bun.$`test -d ${old.dir}`.nothrow().quiet();
          expect(folder.exitCode).toBe(1);
        } finally {
          endEach(started);
        }
      },
      { isUnleased: true },
    );
  },
  CARRIED_TEST_MS,
);
