import type { AgyMirrorDeps, AgyMirrorStats } from "./agy-mirror.types.ts";

/* The watched mirror's edges and state (`agy-mirror-watch.service.ts`). */

interface Closable {
  close(): void;
}

interface WatchCallbacks {
  onEvent(): void;
  /** The watch has ended and should be made again. */
  onError(): void;
}

/** What the mirror watches, each telling of a change; undefined where the host cannot watch it. */
interface MirrorWatchEdges {
  /** Whether this host's watches tell of a write inside a file, as Linux's `inotify` does. */
  readonly canSeeWrites: boolean;
  watchSummaries(callbacks: WatchCallbacks): Promise<Closable | undefined>;
  watchTranscript(conversationId: string, callbacks: WatchCallbacks): Promise<Closable | undefined>;
  /** Monotonic milliseconds. */
  now(): number;
}

interface MirrorWatch {
  /** One pass: the full one when it is due, or the conversations a change named. */
  runPass(): Promise<AgyMirrorStats | undefined>;
  /** How long the mirror may sleep before its next pass, unless a change wakes it. */
  sleepMs(): number;
  close(): void;
}

interface WatchState {
  readonly deps: AgyMirrorDeps;
  readonly edges: MirrorWatchEdges;
  wake(): void;
  readonly watched: Map<string, Closable>;
  /** Each conversation's latest watch attempt, so an older watch's end does not undo a newer one. */
  readonly attempts: Map<string, number>;
  /** Conversations named with no watch yet. */
  readonly unwatched: Set<string>;
  /** Conversations a transcript event named since the last pass. */
  readonly changed: Set<string>;
  /** Conversations whose last sync failed, named again on the next pass. */
  readonly failed: Set<string>;
  /** Each listed conversation's title and step count when last seen, so a pass syncs those that differ. */
  readonly seen: Map<string, string>;
  /** Conversations a live session owned at the last pass, which the mirror leaves to it. */
  owned: ReadonlySet<string>;
  summaries: Closable | undefined;
  nextFullAt: number | undefined;
  /** When the mirror looks again after a change to the summaries. */
  lookAgainAt: number | undefined;
  /** The last pass threw, so the next comes five seconds later, never at once. */
  hasFailedPass: boolean;
  /** A full pass has begun, so a later one finding the summaries changed unannounced makes their watch again. */
  hasRunFullPass: boolean;
}

export type { Closable, MirrorWatch, MirrorWatchEdges, WatchCallbacks, WatchState };
