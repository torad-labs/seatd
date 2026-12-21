import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { launch, PLAN } from "./_pipe-meter-scene.ts";
import { inScene, SEAT, until } from "./_pipe-scene.ts";

/*
 * A seat the program in a Desktop pipe seat starts is drawn as one of the session's tasks: its start, a change of
 * what it is doing, and its end each reach Desktop within the launcher's old one-and-a-half-second clock and a
 * margin. The daemon tells the launcher's held ask of each change, as one that offers `pipe-child-seats-changed`
 * does; a launcher that reads on the news and one that reads on its clock both keep the bound, so the tests say how
 * soon a change is drawn, not how. The bound also holds where no ask carries the news: while the launcher puts a line
 * of seatd's in, and after seatd restarts.
 */

/** The launcher's old clock, and a second for a loaded machine. */
const DRAWN_WITHIN_MS = 2500;
const LOOK_MS = 10;
const TEST_MS = 30_000;
const INIT = '{"type":"system","subtype":"init","session_id":"program-session"}';
const NEWS: JsonObject = { ok: true, result: { childSeatsChanged: true } };
/** A line of seatd's for the program, and the caller's own line it has to wait behind while that one is unfinished. */
const SEATD_LINE: JsonObject = {
  ok: true,
  result: { id: "line-1", line: '{"type":"user","note":"from seatd"}' },
};
const CALLER_LINE = '{"type":"user","note":"from the caller"}';
const CALLER_LINE_CUT = 12;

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

test(
  "a seat the program starts while the launcher is putting a line in is drawn within the old clock",
  async () => {
    const seats: { rows: readonly JsonObject[] } = { rows: [] };
    const script = { pipeSpawn: PLAN, hasPipeControl: true, hasChildSeatNews: true, pipeInput: [], seats };
    await inScene(script, async (scene) => {
      const { daemon, host } = scene;
      const { finish, seen } = launch(scene);
      await until(() => host.started.length > 0, "the program started");
      host.started[0]?.say(INIT);
      await until(() => daemon.hasHeldAsk(), "the launcher asks for lines");
      // The caller is in the middle of a line, so seatd's line waits and no ask is out meanwhile.
      host.send(CALLER_LINE.slice(0, CALLER_LINE_CUT));
      daemon.offer(SEATD_LINE);
      await until(() => !daemon.hasHeldAsk(), "seatd's line handed to the launcher");
      const drawn = drawnWithin(seen, "task_started");
      seats.rows = [childRow({})];
      expect(await drawn).toBeDefined();
      host.send(`${CALLER_LINE.slice(CALLER_LINE_CUT)}\n`);
      expect(await finish()).toBe(0);
    });
  },
  TEST_MS,
);

test(
  "a seat the program starts on a seatd that restarted is drawn within the old clock",
  async () => {
    const seats: { rows: readonly JsonObject[] } = { rows: [] };
    const script = { pipeSpawn: PLAN, hasPipeControl: true, hasChildSeatNews: true, pipeInput: [], seats };
    await inScene(script, async (scene) => {
      const { daemon, host } = scene;
      const { finish, seen } = launch(scene);
      await until(() => host.started.length > 0, "the program started");
      host.started[0]?.say(INIT);
      await until(() => daemon.hasHeldAsk(), "the launcher asks for lines");
      // The restarted seatd has none of the news the one before kept, and tells of nothing it did not see.
      daemon.restart({ ...script, pipeInput: [] });
      const drawn = drawnWithin(seen, "task_started");
      seats.rows = [childRow({})];
      expect(await drawn).toBeDefined();
      expect(await finish()).toBe(0);
    });
  },
  TEST_MS,
);
