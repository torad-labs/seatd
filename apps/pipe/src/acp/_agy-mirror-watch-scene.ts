import { createMirrorWorld } from "./_agy-mirror-world.ts";
import type { JsonValue } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import type { AgyConversationSummary, AgyMirrorDeps } from "./agy-mirror.types.ts";
import { createMirrorWatch } from "./agy-mirror-watch.service.ts";
import type { MirrorWatch, MirrorWatchEdges, WatchCallbacks } from "./agy-mirror-watch.types.ts";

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
  /** Transcript watches opened and closed, in order, as `open <id>` and `close <id>`. */
  readonly watchLog: string[];
  readonly watch: MirrorWatch;
  summaries: WatchCallbacks | undefined;
  /** How many summaries watches the mirror has made. */
  summaryWatches: number;
  /** Summaries watches opened and closed, in order, as `open <n>` and `close <n>`. */
  readonly summaryLog: string[];
  /** Whether reading `agy`'s list of conversations fails now. */
  isListBroken: boolean;
  /** Whether reading `agy`'s MCP catalog fails now, which fails a whole pass. */
  isCatalogBroken: boolean;
  clock: number;
  wakes: number;
}

/** `deps` whose transcript reads fail while `unreadable`, and whose list or catalog fails while broken. */
function failingReads(deps: AgyMirrorDeps, scene: () => WatchScene): AgyMirrorDeps {
  return {
    ...deps,
    listConversations: (): Promise<readonly AgyConversationSummary[]> => {
      if (scene().isListBroken) {
        return Promise.reject(new Error("the summaries cannot be read"));
      }
      return deps.listConversations();
    },
    listMcpServerNames: (): Promise<readonly string[]> => {
      if (scene().isCatalogBroken) {
        return Promise.reject(new Error("the catalog cannot be read"));
      }
      return deps.listMcpServerNames();
    },
    readAgyTranscriptSize: (id: string): Promise<number> => {
      if (scene().unreadable.has(id)) {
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
      scene().summaryWatches += 1;
      const made = scene().summaryWatches;
      scene().summaryLog.push(`open ${made}`);
      return Promise.resolve({
        close: (): void => {
          scene().summaryLog.push(`close ${made}`);
        },
      });
    },
    watchTranscript: (id: string, callbacks: WatchCallbacks): Promise<Closable | undefined> => {
      if (scene().unwatchable.has(id)) {
        return Promise.resolve(undefined);
      }
      scene().transcripts.set(id, callbacks);
      scene().watchLog.push(`open ${id}`);
      return Promise.resolve({
        close: (): void => {
          scene().closed.push(id);
          scene().watchLog.push(`close ${id}`);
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
  const world = createMirrorWorld({ conversations, agyLogs, activeIds: owned });
  const edges = edgesOf((): WatchScene => scene, options.canSeeWrites ?? true);
  const scene: WatchScene = {
    world,
    conversations,
    agyLogs,
    owned,
    transcripts: new Map(),
    unwatchable: new Set(),
    unreadable: new Set(),
    closed: [],
    watchLog: [],
    watch: createMirrorWatch(
      failingReads(world.deps, (): WatchScene => scene),
      edges,
      (): void => {
        scene.wakes += 1;
      },
    ),
    summaries: undefined,
    summaryWatches: 0,
    summaryLog: [],
    isListBroken: false,
    isCatalogBroken: false,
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
