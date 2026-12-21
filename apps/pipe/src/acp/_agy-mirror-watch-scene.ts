import { createMirrorWorld } from "./_agy-mirror-world.ts";
import type { JsonValue } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import type { AgyConversationSummary, AgyMirrorDeps } from "./agy-mirror.types.ts";
import {
  createMirrorWatch,
  type MirrorWatch,
  type MirrorWatchEdges,
  type WatchCallbacks,
} from "./agy-mirror-watch.service.ts";

/*
 * The watched mirror over a world held in memory, for its tests: `agy`'s conversations and transcripts as the test
 * writes them, a clock the test moves, and the watches the mirror made, which the test fires as `agy`'s writes would.
 */

const ONE = "agy-one";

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

interface WatchScene {
  readonly world: ReturnType<typeof createMirrorWorld>;
  readonly conversations: AgyConversationSummary[];
  readonly agyLogs: Map<string, string>;
  readonly owned: Set<string>;
  /** Each conversation's live transcript watch. */
  readonly transcripts: Map<string, WatchCallbacks>;
  /** Conversations whose transcript cannot be watched yet. */
  readonly unwatchable: Set<string>;
  /** Conversations whose transcript cannot be read now. */
  readonly unreadable: Set<string>;
  /** Watches the mirror closed, by conversation. */
  readonly closed: string[];
  readonly watch: MirrorWatch;
  summaries: WatchCallbacks | undefined;
  clock: number;
  wakes: number;
}

/** `deps` with each transcript read failing while its conversation is in `unreadable`. */
function failingReads(deps: AgyMirrorDeps, unreadable: ReadonlySet<string>): AgyMirrorDeps {
  return {
    ...deps,
    readAgyTranscriptSize: (id: string): Promise<number> => {
      if (unreadable.has(id)) {
        return Promise.reject(new Error(`${id} cannot be read`));
      }
      return deps.readAgyTranscriptSize(id);
    },
  };
}

interface Closable {
  close(): void;
}

function edgesOf(scene: () => WatchScene, canSeeWrites: boolean): MirrorWatchEdges {
  return {
    canSeeWrites,
    watchSummaries: (callbacks: WatchCallbacks): Promise<Closable> => {
      scene().summaries = callbacks;
      return Promise.resolve({ close: (): void => undefined });
    },
    watchTranscript: (id: string, callbacks: WatchCallbacks): Promise<Closable | undefined> => {
      if (scene().unwatchable.has(id)) {
        return Promise.resolve(undefined);
      }
      scene().transcripts.set(id, callbacks);
      return Promise.resolve({
        close: (): void => {
          scene().closed.push(id);
          if (scene().transcripts.get(id) === callbacks) {
            scene().transcripts.delete(id);
          }
        },
      });
    },
    now: (): number => scene().clock,
  };
}

function openWatchScene(options: { readonly canSeeWrites?: boolean } = {}): WatchScene {
  const conversations = [summaryOf(ONE, "One")];
  const agyLogs = new Map([[ONE, userLine("first question")]]);
  const owned = new Set<string>();
  const unreadable = new Set<string>();
  const world = createMirrorWorld({ conversations, agyLogs, activeIds: owned });
  const edges = edgesOf((): WatchScene => scene, options.canSeeWrites ?? true);
  const scene: WatchScene = {
    world,
    conversations,
    agyLogs,
    owned,
    transcripts: new Map(),
    unwatchable: new Set(),
    unreadable,
    closed: [],
    watch: createMirrorWatch(failingReads(world.deps, unreadable), edges, () => {
      scene.wakes += 1;
    }),
    summaries: undefined,
    clock: 0,
    wakes: 0,
  };
  return scene;
}

function appendTo(scene: WatchScene, id: string, text: string): void {
  scene.agyLogs.set(id, `${scene.agyLogs.get(id) ?? ""}${userLine(text)}`);
}

export type { WatchScene };
export { appendTo, ONE, openWatchScene, summaryOf, userLine };
