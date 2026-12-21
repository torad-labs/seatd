import { expect, test } from "bun:test";
import { appendTo, ONE, openWatchScene, summaryOf, userLine } from "./_agy-mirror-watch-scene.ts";
import { FULL_PASS_MS, SETTLE_LOOK_MS, UNWATCHED_LOOK_MS } from "./agy-mirror-watch.service.ts";

/*
 * The watched mirror's passes over a world held in memory: what each watch tells of reaches the mirror on the next
 * pass, and where no watch holds, the mirror looks again within the old five seconds.
 */

const TWO = "agy-two";

test("the first pass mirrors everything, and with every watch holding the mirror sleeps until the full pass", async () => {
  const scene = openWatchScene();
  expect(await scene.watch.runPass()).toMatchObject({ scanned: 1, mirrored: 1 });
  expect(scene.world.claudeLogs.get(ONE)).toContain("first question");
  expect(await scene.watch.runPass()).toBeUndefined();
  expect(scene.watch.sleepMs()).toBe(FULL_PASS_MS);
});

test("a transcript agy writes to wakes the mirror, and the next pass mirrors it", async () => {
  const scene = openWatchScene();
  await scene.watch.runPass();
  appendTo(scene, ONE, "second question");
  scene.transcripts.get(ONE)?.onEvent();
  expect(scene.wakes).toBe(1);
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 1 });
  expect(scene.world.claudeLogs.get(ONE)).toContain("second question");
});

test("a conversation the summaries name is mirrored and watched from then on", async () => {
  const scene = openWatchScene();
  await scene.watch.runPass();
  scene.conversations.push(summaryOf(TWO, "Two"));
  scene.agyLogs.set(TWO, userLine("new conversation"));
  scene.summaries?.onEvent();
  expect(scene.wakes).toBe(1);
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 1 });
  expect(scene.world.claudeLogs.get(TWO)).toContain("new conversation");
  expect(scene.transcripts.has(TWO)).toBe(true);
});

test("a summaries change whose row cannot be read yet is looked at again a second later", async () => {
  const scene = openWatchScene();
  await scene.watch.runPass();
  scene.agyLogs.set(TWO, userLine("committed late"));
  // agy's log write tells of the row before the row can be read.
  scene.summaries?.onEvent();
  expect(await scene.watch.runPass()).toBeUndefined();
  expect(scene.watch.sleepMs()).toBe(SETTLE_LOOK_MS);
  scene.conversations.push(summaryOf(TWO, "Two"));
  scene.clock = SETTLE_LOOK_MS;
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 1 });
  expect(scene.world.claudeLogs.get(TWO)).toContain("committed late");
  expect(scene.watch.sleepMs()).toBe(FULL_PASS_MS - SETTLE_LOOK_MS);
});

test("a renamed conversation is mirrored on the pass the summaries wake", async () => {
  const scene = openWatchScene();
  await scene.watch.runPass();
  scene.conversations[0] = summaryOf(ONE, "One, renamed");
  scene.summaries?.onEvent();
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 1 });
  expect(scene.world.claudeLogs.get(ONE)).toContain("One, renamed");
});

test("a conversation with no transcript watch is looked at every five seconds until one holds", async () => {
  const scene = openWatchScene();
  scene.unwatchable.add(ONE);
  await scene.watch.runPass();
  expect(scene.watch.sleepMs()).toBe(UNWATCHED_LOOK_MS);
  appendTo(scene, ONE, "written unwatched");
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 1 });
  expect(scene.world.claudeLogs.get(ONE)).toContain("written unwatched");
  scene.unwatchable.delete(ONE);
  await scene.watch.runPass();
  expect(scene.watch.sleepMs()).toBe(FULL_PASS_MS);
});

test("a transcript watch that ends is looked past every five seconds, and made again on the next pass", async () => {
  const scene = openWatchScene();
  await scene.watch.runPass();
  scene.transcripts.get(ONE)?.onError();
  expect(scene.wakes).toBe(1);
  expect(scene.watch.sleepMs()).toBe(UNWATCHED_LOOK_MS);
  appendTo(scene, ONE, "written while the watch was down");
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 1 });
  expect(scene.world.claudeLogs.get(ONE)).toContain("written while the watch was down");
  expect(scene.transcripts.has(ONE)).toBe(true);
  expect(scene.watch.sleepMs()).toBe(FULL_PASS_MS);
});

test("a conversation a live session owns is left to it, and taken up within five seconds of its release", async () => {
  const scene = openWatchScene();
  scene.owned.add(ONE);
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 0, skippedActive: 1 });
  expect(scene.watch.sleepMs()).toBe(UNWATCHED_LOOK_MS);
  // Its owner's writes wake nothing: the mirror would only skip it.
  scene.transcripts.get(ONE)?.onEvent();
  expect(scene.wakes).toBe(0);
  scene.owned.delete(ONE);
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 1 });
  expect(scene.world.claudeLogs.get(ONE)).toContain("first question");
  expect(scene.watch.sleepMs()).toBe(FULL_PASS_MS);
});

test("a conversation whose sync failed is tried again within five seconds", async () => {
  const scene = openWatchScene();
  await scene.watch.runPass();
  appendTo(scene, ONE, "written while unreadable");
  scene.unreadable.add(ONE);
  scene.transcripts.get(ONE)?.onEvent();
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 0 });
  expect(scene.watch.sleepMs()).toBe(UNWATCHED_LOOK_MS);
  scene.unreadable.delete(ONE);
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 1 });
  expect(scene.world.claudeLogs.get(ONE)).toContain("written while unreadable");
  expect(scene.watch.sleepMs()).toBe(FULL_PASS_MS);
});

test("a summaries watch that ends is looked past every five seconds, and made again on the next pass", async () => {
  const scene = openWatchScene();
  await scene.watch.runPass();
  const ended = scene.summaries;
  ended?.onError();
  expect(scene.wakes).toBe(1);
  expect(scene.watch.sleepMs()).toBe(UNWATCHED_LOOK_MS);
  await scene.watch.runPass();
  expect(scene.summaries).not.toBe(ended);
  expect(scene.watch.sleepMs()).toBe(FULL_PASS_MS);
});

test("the full pass catches a write no watch told of, and makes that watch again", async () => {
  const scene = openWatchScene();
  await scene.watch.runPass();
  const silent = scene.transcripts.get(ONE);
  appendTo(scene, ONE, "missed by the watch");
  expect(await scene.watch.runPass()).toBeUndefined();
  scene.clock = FULL_PASS_MS;
  expect(scene.watch.sleepMs()).toBe(0);
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 1 });
  expect(scene.world.claudeLogs.get(ONE)).toContain("missed by the watch");
  expect(scene.closed).toEqual([ONE]);
  // The new watch opens before the old one closes, so no write falls between them.
  expect(scene.watchLog).toEqual([`open ${ONE}`, `open ${ONE}`, `close ${ONE}`]);
  const current = scene.transcripts.get(ONE);
  expect(current).not.toBe(silent);
  // The old watch's end, coming late, leaves the new one alone.
  silent?.onError();
  expect(scene.transcripts.get(ONE)).toBe(current);
  expect(scene.wakes).toBe(0);
  expect(scene.watch.sleepMs()).toBe(FULL_PASS_MS);
});

test("the full pass makes the summaries watch again when a change there went unannounced", async () => {
  const scene = openWatchScene();
  await scene.watch.runPass();
  const silent = scene.summaries;
  scene.conversations.push(summaryOf(TWO, "Two"));
  scene.agyLogs.set(TWO, userLine("missed by the summaries watch"));
  scene.clock = FULL_PASS_MS;
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 1 });
  expect(scene.world.claudeLogs.get(TWO)).toContain("missed by the summaries watch");
  expect(scene.summaryLog).toEqual(["open 1", "open 2", "close 1"]);
  expect(scene.summaries).not.toBe(silent);
  // The old watch's end, coming late, leaves the new one alone.
  silent?.onError();
  expect(scene.wakes).toBe(0);
  expect(scene.watch.sleepMs()).toBe(FULL_PASS_MS);
});

test("a full pass that failed still counts, so the next one makes a silent summaries watch again", async () => {
  const scene = openWatchScene();
  scene.isCatalogBroken = true;
  await expect(scene.watch.runPass()).rejects.toThrow("the catalog cannot be read");
  scene.isCatalogBroken = false;
  scene.conversations.push(summaryOf(TWO, "Two"));
  scene.agyLogs.set(TWO, userLine("missed after a failed pass"));
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 2 });
  expect(scene.world.claudeLogs.get(TWO)).toContain("missed after a failed pass");
  expect(scene.summaryWatches).toBe(2);
});

test("a failed read of agy's list is tried again within five seconds, and forgets nothing", async () => {
  const scene = openWatchScene();
  await scene.watch.runPass();
  scene.isListBroken = true;
  appendTo(scene, ONE, "written while the list was unreadable");
  scene.transcripts.get(ONE)?.onEvent();
  await expect(scene.watch.runPass()).rejects.toThrow("the summaries cannot be read");
  expect(scene.watch.sleepMs()).toBe(UNWATCHED_LOOK_MS);
  scene.clock = FULL_PASS_MS;
  await expect(scene.watch.runPass()).rejects.toThrow("the summaries cannot be read");
  // A failing pass is followed on the old clock, never at once.
  expect(scene.watch.sleepMs()).toBe(UNWATCHED_LOOK_MS);
  expect(scene.closed).toEqual([]);
  scene.isListBroken = false;
  expect(await scene.watch.runPass()).toMatchObject({ scanned: 1, mirrored: 1 });
  expect(scene.world.claudeLogs.get(ONE)).toContain("written while the list was unreadable");
  expect(scene.transcripts.has(ONE)).toBe(true);
  expect(scene.watch.sleepMs()).toBe(FULL_PASS_MS);
});

test("the full pass forgets a conversation agy no longer lists, and its watch", async () => {
  const scene = openWatchScene();
  scene.conversations.push(summaryOf(TWO, "Two"));
  scene.agyLogs.set(TWO, userLine("soon gone"));
  scene.unwatchable.add(TWO);
  await scene.watch.runPass();
  expect(scene.watch.sleepMs()).toBe(UNWATCHED_LOOK_MS);
  scene.conversations.splice(0);
  scene.clock = FULL_PASS_MS;
  await scene.watch.runPass();
  expect(scene.closed).toEqual([ONE]);
  expect(scene.watch.sleepMs()).toBe(FULL_PASS_MS);
});

test("where watches do not tell of writes, every pass syncs everything every five seconds, as before", async () => {
  const scene = openWatchScene({ canSeeWrites: false });
  expect(await scene.watch.runPass()).toMatchObject({ scanned: 1, mirrored: 1 });
  expect(scene.watch.sleepMs()).toBe(UNWATCHED_LOOK_MS);
  appendTo(scene, ONE, "written unannounced");
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 1 });
  expect(scene.world.claudeLogs.get(ONE)).toContain("written unannounced");
  expect(scene.transcripts.size).toBe(0);
});
