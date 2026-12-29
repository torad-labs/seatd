import { expect, test } from "bun:test";
import { appendTo, ONE, openWatchScene, summaryOf } from "./_agy-mirror-watch-scene.ts";
import { userLine } from "./_agy-mirror-world.ts";
import { FULL_PASS_MS, SETTLE_LOOK_MS, UNWATCHED_LOOK_MS } from "./agy-mirror-watch.service.ts";

/*
 * The watched mirror's passes over a world held in memory: what each watch tells of reaches the mirror on the next
 * pass, and where no watch holds, the mirror looks again within five seconds.
 */

const TWO = "agy-two";

test("only a released conversation is mirrored and then it waits for a transcript event", async () => {
  const scene = openWatchScene();
  scene.owned.add(ONE);
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 0, skippedActive: 1 });
  expect(scene.watch.sleepMs()).toBe(UNWATCHED_LOOK_MS);
  scene.transcripts.get(ONE)?.onEvent();
  expect(scene.wakes).toBe(0);
  scene.owned.delete(ONE);
  expect(await scene.watch.runPass()).toMatchObject({ scanned: 1, mirrored: 1 });
  expect(scene.world.claudeLogs.get(ONE)).toContain("first question");
  expect(await scene.watch.runPass()).toBeUndefined();
  expect(scene.watch.sleepMs()).toBe(FULL_PASS_MS);
  appendTo(scene, ONE, "second question");
  scene.transcripts.get(ONE)?.onEvent();
  expect(scene.wakes).toBe(1);
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 1 });
  expect(scene.world.claudeLogs.get(ONE)).toContain("second question");
});

test("summary events discover immediate and delayed rows and refresh titles", async () => {
  const scene = openWatchScene();
  await scene.watch.runPass();
  const added = "agy-three";
  scene.conversations.push(summaryOf(added, "Three"));
  scene.agyLogs.set(added, userLine("new conversation"));
  scene.summaries?.onEvent();
  expect(scene.wakes).toBe(1);
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 1 });
  expect(scene.world.claudeLogs.get(added)).toContain("new conversation");
  expect(scene.transcripts.has(added)).toBe(true);
  scene.conversations[0] = summaryOf(ONE, "One, renamed");
  scene.summaries?.onEvent();
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 1 });
  expect(scene.world.claudeLogs.get(ONE)).toContain("One, renamed");

  scene.agyLogs.set(TWO, userLine("committed late"));
  scene.summaries?.onEvent();
  expect(await scene.watch.runPass()).toBeUndefined();
  expect(scene.watch.sleepMs()).toBe(SETTLE_LOOK_MS);
  scene.conversations.push(summaryOf(TWO, "Two"));
  scene.clock = SETTLE_LOOK_MS;
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 1 });
  expect(scene.world.claudeLogs.get(TWO)).toContain("committed late");
  expect(scene.transcripts.has(TWO)).toBe(true);
  expect(scene.watch.sleepMs()).toBe(FULL_PASS_MS - SETTLE_LOOK_MS);
});

test("an unwatched transcript is polled until attached and goes back to polling on watch failure", async () => {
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
  scene.transcripts.get(ONE)?.onError();
  expect(scene.wakes).toBe(1);
  expect(scene.watch.sleepMs()).toBe(UNWATCHED_LOOK_MS);
  appendTo(scene, ONE, "written while the watch was down");
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 1 });
  expect(scene.world.claudeLogs.get(ONE)).toContain("written while the watch was down");
  expect(scene.transcripts.has(ONE)).toBe(true);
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

test("a full pass replaces silent watches, catches missed writes and ignores late errors", async () => {
  const scene = openWatchScene();
  expect(await scene.watch.runPass()).toMatchObject({ scanned: 1, mirrored: 1 });
  const transcript = scene.transcripts.get(ONE);
  appendTo(scene, ONE, "missed by the watch");
  expect(await scene.watch.runPass()).toBeUndefined();
  scene.clock = FULL_PASS_MS;
  expect(scene.watch.sleepMs()).toBe(0);
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 1 });
  expect(scene.world.claudeLogs.get(ONE)).toContain("missed by the watch");
  expect(scene.watchLog).toEqual([`open ${ONE}`, `open ${ONE}`, `close ${ONE}`]);
  const current = scene.transcripts.get(ONE);
  expect(current).not.toBe(transcript);
  transcript?.onError();
  expect(scene.transcripts.get(ONE)).toBe(current);
  expect(scene.wakes).toBe(0);
  expect(scene.watch.sleepMs()).toBe(FULL_PASS_MS);

  const { summaries } = scene;
  scene.conversations.push(summaryOf(TWO, "Two"));
  scene.agyLogs.set(TWO, userLine("missed by the summaries watch"));
  scene.clock += FULL_PASS_MS;
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 1 });
  expect(scene.world.claudeLogs.get(TWO)).toContain("missed by the summaries watch");
  expect(scene.summaryLog).toEqual(["open 1", "open 2", "close 1"]);
  expect(scene.summaries).not.toBe(summaries);
  summaries?.onError();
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
  // A failing pass is followed five seconds later, never at once.
  expect(scene.watch.sleepMs()).toBe(UNWATCHED_LOOK_MS);
  expect(scene.watchLog).toEqual([`open ${ONE}`]);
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
  expect(scene.watchLog).toEqual([`open ${ONE}`, `close ${ONE}`]);
  expect(scene.watch.sleepMs()).toBe(FULL_PASS_MS);
});

test("where watches do not tell of writes, every pass syncs everything every five seconds", async () => {
  const scene = openWatchScene({ canSeeWrites: false });
  expect(await scene.watch.runPass()).toMatchObject({ scanned: 1, mirrored: 1 });
  expect(scene.watch.sleepMs()).toBe(UNWATCHED_LOOK_MS);
  appendTo(scene, ONE, "written unannounced");
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 1 });
  expect(scene.world.claudeLogs.get(ONE)).toContain("written unannounced");
  expect(scene.transcripts.size).toBe(0);
});
