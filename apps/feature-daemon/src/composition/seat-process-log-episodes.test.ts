import { describe, expect, test } from "bun:test";
import {
  alpha,
  CODEX_IN_SHARED,
  EPISODE_ENDED_AGAIN_MS,
  EPISODE_ENDED_MS,
  ended,
  FIRST_PID,
  FIRST_START_MS,
  rig,
  started,
} from "./_seat-process-log-rig.ts";

/** The pid a process has once its episode is moved onto another. */
const REPLACEMENT_PID = 977;

/** The name the seat service gives an episode it opens, so that it can find that episode again. */
const EPISODE_LABEL = "episode-7";

describe("seat process log, the episodes the seat service writes through it", () => {
  test("an episode the seat service opens and ends through the log is the store's, and the log answers each stamp as the store did", () => {
    const { log, stored } = rig();
    const id = log.episodes.open(started(alpha, { pid: FIRST_PID, startedAt: FIRST_START_MS }));
    expect(stored.get(id)?.pid).toBe(FIRST_PID);

    expect(log.episodes.stampTerminal(id, ended(EPISODE_ENDED_MS))).toBe(true);
    expect(log.episodes.stampTerminal(id, ended(EPISODE_ENDED_AGAIN_MS))).toBe(false);
    expect(stored.get(id)?.terminal?.at).toBe(EPISODE_ENDED_MS);
  });

  test("an episode whose process is replaced is listed under the new pid, as the store holds it", async () => {
    const { log, stored, start, at } = rig();
    at(FIRST_START_MS);
    const { id } = await start(alpha, { launch: CODEX_IN_SHARED, startedAt: FIRST_START_MS });

    log.episodes.replacePid(id, REPLACEMENT_PID);

    expect(stored.get(id)?.pid).toBe(REPLACEMENT_PID);
    expect(log.list().map((entry) => [entry.seat, entry.process.pid])).toEqual([[alpha, REPLACEMENT_PID]]);
  });

  test("the log finds an open episode by its label, lists it open and reads it back, and says so once it has ended", () => {
    const { log, stored } = rig();
    const id = log.episodes.open({
      ...started(alpha, { pid: FIRST_PID, startedAt: FIRST_START_MS }),
      label: EPISODE_LABEL,
    });

    expect(log.episodes.hasLabel(EPISODE_LABEL)).toBe(true);
    expect(log.episodes.listOpen()).toEqual([
      { id, seat: alpha, label: EPISODE_LABEL, startedAt: FIRST_START_MS },
    ]);
    expect(log.episodes.get(id)?.pid).toBe(FIRST_PID);

    log.episodes.stampTerminal(id, ended(EPISODE_ENDED_MS));

    expect(log.episodes.hasLabel(EPISODE_LABEL)).toBe(false);
    expect(log.episodes.listOpen()).toEqual([]);
    expect(log.episodes.get(id)?.terminal?.at).toBe(EPISODE_ENDED_MS);
    expect(stored.get(id)?.terminal?.at).toBe(EPISODE_ENDED_MS);
  });
});
