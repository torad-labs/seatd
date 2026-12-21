import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { launch, PLAN } from "./_pipe-meter-scene.ts";
import { inScene, SEAT, until } from "./_pipe-scene.ts";

/*
 * A seat the program in a Desktop pipe seat starts is drawn as one of the session's tasks: its start, a change of
 * what it is doing, and its end each reach Desktop within the launcher's old one-and-a-half-second clock and a
 * margin. The daemon tells the launcher's held ask of each change, as one that offers `pipe-child-seats-changed`
 * does; a launcher that reads on the news and one that reads on its clock both keep the bound, so the test says how
 * soon a change is drawn, not how.
 */

/** The launcher's old clock, and a second for a loaded machine. */
const DRAWN_WITHIN_MS = 2500;
const LOOK_MS = 10;
const TEST_MS = 30_000;
const INIT = '{"type":"system","subtype":"init","session_id":"program-session"}';
const NEWS: JsonObject = { ok: true, result: { childSeatsChanged: true } };

function childRow(fields: JsonObject): JsonObject {
  return {
    seat: "desk-helper",
    pid: 4242,
    id: "seat_77",
    requester: `seat:${SEAT}`,
    activity: "working",
    exited: false,
    ...fields,
  };
}

function countOf(seen: () => readonly string[], subtype: string): number {
  return seen().filter((line: string): boolean => line.includes(`"subtype":"${subtype}"`)).length;
}

/** How long until Desktop is shown one more frame of `subtype`, or undefined past the bound. */
async function drawnWithin(seen: () => readonly string[], subtype: string): Promise<number | undefined> {
  const before = countOf(seen, subtype);
  const started = performance.now();
  while (performance.now() - started < DRAWN_WITHIN_MS) {
    if (countOf(seen, subtype) > before) {
      return performance.now() - started;
    }
    await Bun.sleep(LOOK_MS);
  }
  return undefined;
}

/** What the launcher's held ask named under a daemon that does or does not offer the news, and how it ended. */
async function asked(hasChildSeatNews: boolean): Promise<{ capabilities: unknown; code: number }> {
  const seen: { capabilities: unknown; code: number } = { capabilities: undefined, code: -1 };
  const script = { pipeSpawn: PLAN, hasPipeControl: true, hasChildSeatNews, pipeInput: [] };
  await inScene(script, async (scene) => {
    const { daemon, host } = scene;
    const { finish } = launch(scene);
    await until(() => host.started.length > 0, "the program started");
    host.started[0]?.say(INIT);
    await until(() => daemon.hasHeldAsk(), "the launcher asks for lines");
    seen.capabilities = daemon.sent("pipeInput").at(-1)?.capabilities;
    seen.code = await finish();
  });
  return seen;
}

test(
  "the launcher asks for news of the seats its program starts only of a daemon that offers it",
  async () => {
    const offered = await asked(true);
    const notOffered = await asked(false);
    expect(offered.code).toBe(0);
    expect(notOffered.code).toBe(0);
    expect(offered.capabilities).toContain("child-seats-changed");
    expect(notOffered.capabilities ?? []).not.toContain("child-seats-changed");
  },
  TEST_MS,
);

test(
  "a seat the program starts, a change of its activity and its end are each drawn within the old clock",
  async () => {
    const seats: { rows: readonly JsonObject[] } = { rows: [] };
    const script = { pipeSpawn: PLAN, hasPipeControl: true, hasChildSeatNews: true, pipeInput: [], seats };
    await inScene(script, async (scene) => {
      const { daemon, host } = scene;
      const { finish, seen } = launch(scene);
      await until(() => host.started.length > 0, "the program started");
      host.started[0]?.say(INIT);
      await until(() => daemon.hasHeldAsk(), "the launcher asks for lines");
      const changes: readonly [readonly JsonObject[], string][] = [
        [[childRow({})], "task_started"],
        [[childRow({ activity: "idle" })], "task_progress"],
        [[childRow({ activity: "idle", exited: true, exitCode: 0 })], "task_notification"],
      ];
      const times: (number | undefined)[] = [];
      for (const [rows, subtype] of changes) {
        const drawn = drawnWithin(seen, subtype);
        seats.rows = rows;
        daemon.offer(NEWS);
        times.push(await drawn);
      }
      expect(times).toHaveLength(changes.length);
      expect(times).not.toContain(undefined);
      expect(await finish()).toBe(0);
    });
  },
  TEST_MS,
);
