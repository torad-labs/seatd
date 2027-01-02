import { expect, test } from "bun:test";

import { createTurnDrawer } from "./acp-turn.service.ts";

/*
 * Resilience tests for desktop commands, transcript `parentUuid`
 * failure safety, and inbox cancel persistence ordering in `seatd-pipe --agy`.
 */

const CLOCK_START = 1_700_000_000_000;

test("a place saved names the last row the transcript holds: none a failed append lost, and one still on its way", async () => {
  const written: string[] = [];
  let attempts = 0;
  let seq = 0;
  const drawer = createTurnDrawer({
    owner: { sessionId: "s-1", cwd: "/repo", version: "2.1.0", entrypoint: "claude-desktop" },
    parentSessionId: "agy-1",
    now: () => CLOCK_START,
    uuid: () => {
      seq += 1;
      return `id-${seq}`;
    },
    writeLine: (): void => undefined,
    log: (): void => undefined,
    transcript: {
      readExisting: () => Promise.resolve(undefined),
      appendLine: (line: string): Promise<void> => {
        attempts += 1;
        if (attempts === 1) {
          return Promise.reject(new Error("ENOSPC"));
        }
        written.push(line);
        return Promise.resolve();
      },
    },
  });
  // The place a delivery cursor is given, each time one is saved: the last row the transcript holds by then.
  const places: (string | null)[] = [];
  const savePlace = (): void =>
    drawer.savePlace((place: string | null): Promise<void> => {
      places.push(place);
      return Promise.resolve();
    });
  drawer.setParentUuid("seed-parent");
  const failed = drawer.persistUser("failed-uuid", { role: "user", content: "one" });
  // Asked while the row is on its way, and again once it is known lost: both are given the row before it.
  savePlace();
  await failed.catch((error: unknown) => {
    expect(String(error)).toContain("ENOSPC");
  });
  savePlace();
  const kept = drawer.persistUser("ok-uuid", { role: "user", content: "two" });
  // Asked in the tick the row is queued, it is given that row, and never the one before it.
  savePlace();
  await kept;
  await drawer.flushTranscript();
  expect(places).toEqual(["seed-parent", "seed-parent", "ok-uuid"]);
  expect(JSON.parse(written[0] ?? "{}")).toMatchObject({ uuid: "ok-uuid", parentUuid: "seed-parent" });
});
