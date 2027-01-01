import { afterAll, expect, test } from "bun:test";

import { createSessionMapStore } from "./acp-files.adapter.ts";

/*
 * The session map is what lets a bridge-named session resume `agy`'s own conversation, since `agy` knows only its own
 * id. On real files: a map that cannot be saved is said on the log, and a resume that finds no map says on the log why
 * it went on in a new `agy` session, and whether a text handoff went with it, instead of passing for a resume.
 */

const scratchDirs: string[] = [];

afterAll(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => Bun.$`rm -rf ${dir}`.quiet()));
});

test("what the map knows of a conversation's servers outlives the turns' writes, and goes with a new conversation", async () => {
  const root = `/tmp/seatd-acp-map-${crypto.randomUUID()}`;
  scratchDirs.push(root);
  const map = createSessionMapStore(`${root}/sessions`);

  await map.write("s-1", { agySessionId: "agy-1", lastSyncedUuid: null, hasPinnedServers: false });
  await map.write("s-1", { agySessionId: "agy-1", lastSyncedUuid: "u-2" });
  expect(await map.read("s-1")).toEqual({
    agySessionId: "agy-1",
    lastSyncedUuid: "u-2",
    hasPinnedServers: false,
  });

  await map.write("s-1", { agySessionId: "agy-2", lastSyncedUuid: "u-3" });
  expect(await map.read("s-1")).toEqual({ agySessionId: "agy-2", lastSyncedUuid: "u-3" });
});
