import { connectToDaemon } from "@seatd/client/fleet-connection";
import type { ClientEvent, SeatdClient } from "@seatd/client/seatd-client";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { daemonAddress } from "./daemon-address.adapter.ts";
import { checkTime, type Limit } from "./endpoint-wait.adapter.ts";
import { DEFAULT_MAX_EVENTS, makeGap } from "./stream-channels.adapter.ts";
import type {
  ObserveStreamOptions,
  StreamCursorStore,
  StreamObservation,
  StreamPollBatch,
} from "./stream-observer.types.ts";

const MAX_TIMER_MS = 2_147_483_647;
const POLL_MS = 25;
const DRAIN_MS = 10;
type Next = IteratorResult<ClientEvent, void>;

function scopedFieldsOf(entry: ClientEvent): JsonObject {
  if ("silentForMs" in entry || entry.kind === "screen-hash-change" || entry.kind === "unrecognized") {
    return {};
  }
  return {
    ...(entry.group !== undefined && { group: entry.group }),
    ...(entry.pid !== undefined && { pid: entry.pid }),
    ...(entry.io !== undefined && { io: entry.io }),
    ...(entry.activity !== undefined && { activity: entry.activity }),
    ...(entry.seq !== undefined && { seq: entry.seq }),
    ...(entry.assessedActivity !== undefined && { assessedActivity: entry.assessedActivity }),
  };
}

function daemonEventPayloadOf(entry: ClientEvent): JsonObject {
  const base: JsonObject = { event: entry.kind, seat: entry.seat, ...scopedFieldsOf(entry) };
  if (entry.kind === "exit") {
    return {
      ...base,
      ...(entry.exitCode !== undefined && { exitCode: entry.exitCode }),
      ...(entry.signal !== undefined && { signal: entry.signal }),
      ...(entry.end !== undefined && { end: entry.end }),
      ...(entry.labels !== undefined && { labels: { ...entry.labels } }),
      ...(entry.omittedLabels !== undefined && { omittedLabels: [...entry.omittedLabels] }),
    };
  }
  if (entry.kind === "output") {
    return { ...base, ...(entry.chunk !== undefined && { chunk: entry.chunk }) };
  }
  if ("silentForMs" in entry) {
    return {
      ...base,
      silentForMs: entry.silentForMs,
      lastOutputAt: entry.lastOutputAt,
      ...(entry.processCount !== undefined && { processCount: entry.processCount }),
      ...(entry.cpuDeltaTicks !== undefined && { cpuDeltaTicks: entry.cpuDeltaTicks }),
    };
  }
  if (entry.kind === "unrecognized") {
    return { ...base, eventName: entry.eventName };
  }
  return base;
}

interface Subscription {
  readonly run: string;
  readonly watch: string;
  readonly client: SeatdClient;
  readonly iterator: AsyncGenerator<ClientEvent, void, void>;
  pending?: Promise<Next> | undefined;
  buffered: StreamObservation[];
  cursor: number;
  hasEnded?: boolean;
}

const subscriptions = new WeakMap<StreamCursorStore, Map<string, Subscription>>();

/** The poll deadline is not the subscription lifetime. Close only this run's feeds on settlement. */
function releaseDaemonStreams(store: StreamCursorStore, run?: string): void {
  const feeds = subscriptions.get(store);
  if (!feeds) {
    return;
  }
  for (const [key, feed] of feeds) {
    if (run === undefined || run === feed.run) {
      feeds.delete(key);
      feed.client.close();
    }
  }
}

async function subscribe(root: string, options: ObserveStreamOptions): Promise<Subscription> {
  const { run, capability, limit, store } = options;
  const connected = await connectToDaemon({
    rootFlag: root,
    socketPath: daemonAddress(root),
    env: {},
    deadlineMs: performance.now() + (limit.deadline - Date.now()),
  });
  if (!connected.ok) {
    throw new Error("Daemon event connection unavailable");
  }
  const client = connected.value;
  const close = (): void => client.close();
  limit.signal.addEventListener("abort", close, { once: true });
  const timer = setTimeout(close, Math.min(limit.deadline - Date.now(), MAX_TIMER_MS));
  try {
    checkTime(limit);
    const ack = await client.subscribeEvents({ scope: "all" });
    checkTime(limit);
    if (!ack.ok || ack.value.scope !== "all") {
      throw new Error("Daemon event subscription refused");
    }
    const saved = store.readStreamCursor(run, capability.id);
    const watch = crypto.randomUUID();
    const cursor = saved?.cursor ?? 0;
    const buffered: StreamObservation[] = [];
    if (saved) {
      buffered.push(
        makeGap(capability, cursor, cursor + 1, "Daemon event subscription restarted without replay"),
      );
    } else {
      // Register the live watch before reading any event. A crash before the
      // first batch commit must still leave evidence of the interrupted feed.
      store.saveStreamCursor({ run, capId: capability.id, source: capability.source, watch, cursor });
    }
    return { run, watch, client, iterator: client.events(), buffered, cursor: cursor + buffered.length };
  } catch (error) {
    close();
    throw error;
  } finally {
    clearTimeout(timer);
    limit.signal.removeEventListener("abort", close);
  }
}

/** Keep the very same pending read after an idle timeout; a second next()
 * would strand the first event to arrive between polls. */
async function nextEvent(feed: Subscription, until: number, limit: Limit): Promise<Next | undefined> {
  checkTime(limit);
  const idle = Promise.withResolvers<undefined>();
  const wake = (): void => idle.resolve(undefined);
  const timer = setTimeout(wake, Math.max(0, until - Date.now()));
  limit.signal.addEventListener("abort", wake, { once: true });
  try {
    feed.pending ??= feed.iterator.next();
    const next = await Promise.race([feed.pending, idle.promise]);
    checkTime(limit);
    if (next !== undefined) {
      feed.pending = undefined;
    }
    return next;
  } finally {
    clearTimeout(timer);
    limit.signal.removeEventListener("abort", wake);
  }
}

function collect(feed: Subscription, options: ObserveStreamOptions): Promise<boolean> {
  const { capability, limit, maxEvents = DEFAULT_MAX_EVENTS } = options;
  const until = Math.min(limit.deadline, Date.now() + POLL_MS);
  const end = feed.cursor + maxEvents;
  async function readNext(): Promise<boolean> {
    if (feed.cursor >= end || Date.now() >= until) {
      return true;
    }
    let deadline = until;
    if (feed.buffered.length > 0) {
      deadline = Math.min(until, Date.now() + DRAIN_MS);
    }
    const next = await nextEvent(feed, deadline, limit);
    if (!next) {
      return true;
    }
    if (next.done === true) {
      return false;
    }
    feed.cursor += 1;
    const { kind } = next.value;
    if (capability.events.includes(kind)) {
      feed.buffered.push({
        kind: "event",
        capId: capability.id,
        source: capability.source,
        watch: feed.watch,
        cursor: feed.cursor,
        eventKind: kind,
        payload: daemonEventPayloadOf(next.value),
      });
    }
    return readNext();
  }
  return readNext();
}

async function pollDaemonEvents(root: string, options: ObserveStreamOptions): Promise<StreamPollBatch> {
  const { store, run, capability, limit } = options;
  const { id: capId, source } = capability;
  const key = JSON.stringify([root, run, capId, source]);
  const feeds = subscriptions.get(store) ?? new Map<string, Subscription>();
  subscriptions.set(store, feeds);
  const saved = store.readStreamCursor(run, capId);
  let feed = feeds.get(key);
  if (!feed) {
    try {
      feed = await subscribe(root, options);
    } catch (error) {
      checkTime(limit);
      const cursor = saved?.cursor ?? 0;
      return { observations: [makeGap(capability, cursor, cursor, String(error))] };
    }
    feeds.set(key, feed);
  }
  if (saved?.watch === feed.watch) {
    feed.buffered = feed.buffered.filter((row) => {
      if (row.kind === "gap") {
        return row.toCursor > saved.cursor;
      }
      return row.cursor > saved.cursor;
    });
  }
  if (feed.buffered.length === 0 && (feed.hasEnded === true || !(await collect(feed, options)))) {
    feed.hasEnded = true;
    feed.client.close();
    // Commit outstanding rows first. The next feed emits its reset gap,
    // including if the program exits between these two calls.
    if (feed.buffered.length === 0) {
      feeds.delete(key);
      return pollDaemonEvents(root, options);
    }
  }
  const cursorUpdate = { run, capId, source, watch: feed.watch, cursor: feed.cursor };
  return { observations: [...feed.buffered], cursorUpdate };
}

export { pollDaemonEvents, releaseDaemonStreams };
