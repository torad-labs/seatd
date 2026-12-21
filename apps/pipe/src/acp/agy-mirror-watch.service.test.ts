import { expect, test } from "bun:test";
import { createMirrorWorld } from "./_agy-mirror-world.ts";
import type { JsonValue } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import type { AgyConversationSummary } from "./agy-mirror.types.ts";
import {
  createMirrorWatch,
  FULL_PASS_MS,
  type MirrorWatch,
  type MirrorWatchEdges,
  SETTLE_LOOK_MS,
  UNWATCHED_LOOK_MS,
  type WatchCallbacks,
} from "./agy-mirror-watch.service.ts";

/*
 * The watched mirror's passes over a world held in memory: what each watch tells of reaches the mirror on the next
 * pass, and where no watch holds, the mirror looks again within the old five seconds.
 */

const ONE = "agy-one";
const TWO = "agy-two";

function stepLine(entries: readonly (readonly [string, JsonValue | undefined])[]): string {
  return `${JSON.stringify(wireObject(entries))}\n`;
}

function userLine(text: string): string {
  return stepLine([
    ["source", "USER_EXPLICIT"],
    ["type", "USER_INPUT"],
    ["created_at", "2026-12-20T20:00:00Z"],
    ["content", `<USER_REQUEST>\n${text}\n</USER_REQUEST>`],
  ]);
}

function summaryOf(conversationId: string, title: string): AgyConversationSummary {
  return { conversationId, title, stepCount: 1, workspaceUris: JSON.stringify(["file:///workspace/app"]) };
}

/** The edges in memory: a clock the test moves, and the watches the mirror made, which the test fires. */
interface Scene {
  readonly world: ReturnType<typeof createMirrorWorld>;
  readonly conversations: AgyConversationSummary[];
  readonly agyLogs: Map<string, string>;
  readonly owned: Set<string>;
  readonly transcripts: Map<string, WatchCallbacks>;
  /** Conversations whose transcript cannot be watched yet. */
  readonly unwatchable: Set<string>;
  readonly watch: MirrorWatch;
  summaries: WatchCallbacks | undefined;
  clock: number;
  wakes: number;
}

function openScene(): Scene {
  const conversations = [summaryOf(ONE, "One")];
  const agyLogs = new Map([[ONE, userLine("first question")]]);
  const owned = new Set<string>();
  const world = createMirrorWorld({ conversations, agyLogs, activeIds: owned });
  const edges: MirrorWatchEdges = {
    watchSummaries: (callbacks: WatchCallbacks) => {
      scene.summaries = callbacks;
      return { close: (): void => undefined };
    },
    watchTranscript: (id: string, callbacks: WatchCallbacks) => {
      if (scene.unwatchable.has(id)) {
        return Promise.resolve(undefined);
      }
      scene.transcripts.set(id, callbacks);
      return Promise.resolve({ close: (): void => undefined });
    },
    now: (): number => scene.clock,
  };
  const scene: Scene = {
    world,
    conversations,
    agyLogs,
    owned,
    transcripts: new Map(),
    unwatchable: new Set(),
    watch: createMirrorWatch(world.deps, edges, () => {
      scene.wakes += 1;
    }),
    summaries: undefined,
    clock: 0,
    wakes: 0,
  };
  return scene;
}

function append(scene: Scene, id: string, text: string): void {
  scene.agyLogs.set(id, `${scene.agyLogs.get(id) ?? ""}${userLine(text)}`);
}

test("the first pass mirrors everything, and with every watch holding the mirror sleeps until the full pass", async () => {
  const scene = openScene();
  expect(await scene.watch.runPass()).toMatchObject({ scanned: 1, mirrored: 1 });
  expect(scene.world.claudeLogs.get(ONE)).toContain("first question");
  expect(await scene.watch.runPass()).toBeUndefined();
  expect(scene.watch.sleepMs()).toBe(FULL_PASS_MS);
});

test("a transcript agy writes to wakes the mirror, and the next pass mirrors it", async () => {
  const scene = openScene();
  await scene.watch.runPass();
  append(scene, ONE, "second question");
  scene.transcripts.get(ONE)?.onEvent();
  expect(scene.wakes).toBe(1);
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 1 });
  expect(scene.world.claudeLogs.get(ONE)).toContain("second question");
});

test("a conversation the summaries name is mirrored and watched from then on", async () => {
  const scene = openScene();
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
  const scene = openScene();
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
  const scene = openScene();
  await scene.watch.runPass();
  scene.conversations[0] = summaryOf(ONE, "One, renamed");
  scene.summaries?.onEvent();
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 1 });
  expect(scene.world.claudeLogs.get(ONE)).toContain("One, renamed");
});

test("a conversation with no transcript watch is looked at every five seconds until one holds", async () => {
  const scene = openScene();
  scene.unwatchable.add(ONE);
  await scene.watch.runPass();
  expect(scene.watch.sleepMs()).toBe(UNWATCHED_LOOK_MS);
  append(scene, ONE, "written unwatched");
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 1 });
  expect(scene.world.claudeLogs.get(ONE)).toContain("written unwatched");
  scene.unwatchable.delete(ONE);
  await scene.watch.runPass();
  expect(scene.watch.sleepMs()).toBe(FULL_PASS_MS);
});

test("a conversation a live session owns is left to it, and taken up within five seconds of its release", async () => {
  const scene = openScene();
  scene.owned.add(ONE);
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 0, skippedActive: 1 });
  expect(scene.watch.sleepMs()).toBe(UNWATCHED_LOOK_MS);
  scene.owned.delete(ONE);
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 1 });
  expect(scene.world.claudeLogs.get(ONE)).toContain("first question");
  expect(scene.watch.sleepMs()).toBe(FULL_PASS_MS);
});

test("a summaries watch that ends is looked past every five seconds, and made again on the next pass", async () => {
  const scene = openScene();
  await scene.watch.runPass();
  const ended = scene.summaries;
  ended?.onError();
  expect(scene.wakes).toBe(1);
  expect(scene.watch.sleepMs()).toBe(UNWATCHED_LOOK_MS);
  await scene.watch.runPass();
  expect(scene.summaries).not.toBe(ended);
  expect(scene.watch.sleepMs()).toBe(FULL_PASS_MS);
});

test("the full pass catches a change no watch told of", async () => {
  const scene = openScene();
  await scene.watch.runPass();
  append(scene, ONE, "missed by the watch");
  expect(await scene.watch.runPass()).toBeUndefined();
  scene.clock = FULL_PASS_MS;
  expect(scene.watch.sleepMs()).toBe(0);
  expect(await scene.watch.runPass()).toMatchObject({ mirrored: 1 });
  expect(scene.world.claudeLogs.get(ONE)).toContain("missed by the watch");
});
