import type { ClientEvent } from "@seatd/client/seatd-client";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import {
  PROCESS_EVENTS_CAPABILITY,
  PROCESS_EVENTS_VERB,
  readProcessEventsReply,
  type ToldProcess,
} from "@seatd/protocol/process-events";
import { readWaitForResult } from "@seatd/protocol/verb-channels";
import type { StreamCapability } from "@seatd/workflow/capabilities";
import { withDaemon } from "./daemon-connection.adapter.ts";
import { checkTime, type Limit } from "./endpoint-wait.adapter.ts";

const PROCESS_POLL_MS = 250;
const EVENT_POLL_MS = 500;
const EVENT_DRAIN_MS = 10;
const DEFAULT_MAX_EVENTS = 16;

interface StreamCursorRecord {
  readonly run: string;
  readonly capId: string;
  readonly source: string;
  readonly watch?: string;
  readonly cursor: number;
}

interface StreamCursorStore {
  readStreamCursor(run: string, capId: string): StreamCursorRecord | undefined;
  saveStreamCursor(record: StreamCursorRecord): void;
}

type StreamObservation =
  | {
      readonly kind: "event";
      readonly capId: string;
      readonly source: string;
      readonly cursor: number;
      readonly watch?: string;
      readonly eventKind: string;
      readonly payload: JsonObject;
    }
  | {
      readonly kind: "gap";
      readonly capId: string;
      readonly source: string;
      readonly fromCursor: number;
      readonly toCursor: number;
      readonly reason: string;
    };

interface StreamPollBatch {
  readonly observations: readonly StreamObservation[];
  readonly cursorUpdate?: StreamCursorRecord;
}

interface ObserveStreamOptions {
  readonly run: string;
  readonly capability: StreamCapability;
  readonly store: StreamCursorStore;
  readonly limit: Limit;
  readonly rootPid?: number;
  readonly maxEvents?: number;
  /** When false, returns `cursorUpdate` for atomic commit with journal observations instead of saving immediately. */
  readonly shouldAutoSaveCursor?: boolean;
}

function processPayloadOf(entry: ToldProcess): JsonObject {
  if (entry.kind === "exited") {
    return { kind: entry.kind, pid: entry.pid, at: entry.at, code: entry.code, signal: entry.signal };
  }
  if (entry.kind === "replaced") {
    return { kind: entry.kind, pid: entry.pid, at: entry.at, command: entry.command, workDir: entry.workDir };
  }
  return {
    kind: entry.kind,
    pid: entry.pid,
    at: entry.at,
    parent: entry.parent,
    command: entry.command,
    workDir: entry.workDir,
  };
}

function clientEventPayloadOf(event: ClientEvent): JsonObject {
  return { event: event.kind, seat: event.seat };
}

function makeGap(
  capability: StreamCapability,
  fromCursor: number,
  toCursor: number,
  reason: string,
): StreamObservation {
  return { kind: "gap", capId: capability.id, source: capability.source, fromCursor, toCursor, reason };
}

function collectProcessObservations(
  capability: StreamCapability,
  options: { readonly saved: StreamCursorRecord | undefined; readonly maxEvents: number },
  reply: { readonly watch: string; readonly next: number; readonly events: readonly ToldProcess[] },
  observations: StreamObservation[],
): StreamCursorRecord {
  const { watch, next, events } = reply;
  const { saved, maxEvents } = options;
  // A watch cursor counts raw entries, not just those selected by this capability.
  let cursor = next - events.length;
  if (saved?.watch !== undefined && saved.watch !== watch) {
    observations.push(
      makeGap(capability, saved.cursor, cursor, "daemon restarted or process-events watch reset"),
    );
  }
  for (const entry of events.slice(0, maxEvents)) {
    cursor += 1;
    if (capability.events.includes(entry.kind)) {
      observations.push({
        kind: "event",
        capId: capability.id,
        source: capability.source,
        watch,
        cursor,
        eventKind: entry.kind,
        payload: processPayloadOf(entry),
      });
    }
  }
  return { run: "", capId: capability.id, source: capability.source, watch, cursor };
}

async function pollProcessEvents(root: string, options: ObserveStreamOptions): Promise<StreamPollBatch> {
  const { run, capability, store, limit, rootPid = process.pid } = options;
  const shouldAutoSave = options.shouldAutoSaveCursor ?? true;
  const saved = store.readStreamCursor(run, capability.id);
  const observations: StreamObservation[] = [];
  let cursorUpdate: StreamCursorRecord | undefined;

  await withDaemon(
    root,
    async (client) => {
      if (!client.hasCapability(PROCESS_EVENTS_CAPABILITY)) {
        const cur = saved?.cursor ?? 0;
        observations.push(
          makeGap(capability, cur, cur, `daemon does not advertise ${PROCESS_EVENTS_CAPABILITY}`),
        );
        return;
      }
      const timeoutMs = Math.min(PROCESS_POLL_MS, Math.max(1, limit.deadline - Date.now()));
      const reply = await client.call(PROCESS_EVENTS_VERB, {
        args: {
          root: rootPid,
          ...(saved?.watch !== undefined && { watch: saved.watch, after: saved.cursor }),
          timeoutMs,
        },
        read: readProcessEventsReply,
      });
      if (!reply.ok) {
        const cur = saved?.cursor ?? 0;
        observations.push(makeGap(capability, cur, cur, `process-events stream error: ${reply.error.kind}`));
        return;
      }
      checkTime(limit);
      const page = { saved, maxEvents: options.maxEvents ?? DEFAULT_MAX_EVENTS };
      cursorUpdate = { ...collectProcessObservations(capability, page, reply.value, observations), run };
      if (shouldAutoSave) {
        store.saveStreamCursor(cursorUpdate);
      }
    },
    limit,
  );
  return { observations, ...(cursorUpdate !== undefined && { cursorUpdate }) };
}

// Channel notifications are not seat events. Consume only the named channels,
// leaving unrelated signals queued for their own readers.
async function pollChannels(root: string, options: ObserveStreamOptions): Promise<StreamPollBatch> {
  const { run, capability, store, limit, maxEvents = DEFAULT_MAX_EVENTS } = options;
  const { id: capId, source } = capability;
  let cursor = store.readStreamCursor(run, capId)?.cursor ?? 0;
  const observations: StreamObservation[] = [];
  await withDaemon(root, async (client) => {
    for (const channel of capability.events) {
      checkTime(limit);
      const reply = await client.call("waitFor", { args: { channel, timeoutMs: 0 }, read: readWaitForResult });
      if (!reply.ok) {
        observations.push(makeGap(capability, cursor, cursor, "Channel unavailable: " + reply.error.kind));
        break;
      }
      if (reply.value.isSignaled && reply.value.channel === channel) {
        cursor += 1;
        observations.push({ kind: "event", capId, source, cursor, eventKind: channel, payload: { channel } });
      }
      if (observations.length >= maxEvents) {
        break;
      }
    }
  }, limit);
  const cursorUpdate = { run, capId, source, cursor };
  if (options.shouldAutoSaveCursor !== false) {
    store.saveStreamCursor(cursorUpdate);
  }
  return { observations, cursorUpdate };
}

async function collectDaemonEvents(options: {
  readonly iterator: AsyncGenerator<ClientEvent, void, void>;
  readonly capability: StreamCapability;
  readonly observations: StreamObservation[];
  readonly maxEvents: number;
  readonly pollUntil: number;
  readonly signal: AbortSignal;
  readonly startCursor: number;
}): Promise<number> {
  const { iterator, capability, observations, maxEvents, pollUntil, signal } = options;

  async function nextStep(cursor: number): Promise<number> {
    if (cursor - options.startCursor >= maxEvents || Date.now() >= pollUntil || signal.aborted) {
      return cursor;
    }
    let maxWait = pollUntil - Date.now();
    if (cursor > options.startCursor) {
      maxWait = Math.min(maxWait, EVENT_DRAIN_MS);
    }
    const remaining = Math.max(1, maxWait);
    const nextEvent = await Promise.race([
      iterator.next(),
      Bun.sleep(remaining).then(() => ({ done: true as const, value: undefined })),
    ]);
    if (nextEvent.done || nextEvent.value === undefined) {
      return cursor;
    }
    const updated = cursor + 1;
    if (!capability.events.includes(nextEvent.value.kind)) {
      return await nextStep(updated);
    }
    observations.push({
      kind: "event",
      capId: capability.id,
      source: capability.source,
      cursor: updated,
      eventKind: nextEvent.value.kind,
      payload: clientEventPayloadOf(nextEvent.value),
    });
    return await nextStep(updated);
  }

  return await nextStep(options.startCursor);
}

async function pollDaemonEvents(root: string, options: ObserveStreamOptions): Promise<StreamPollBatch> {
  const { run, capability, store, limit, maxEvents = DEFAULT_MAX_EVENTS } = options;
  const shouldAutoSave = options.shouldAutoSaveCursor ?? true;
  const saved = store.readStreamCursor(run, capability.id);
  const observations: StreamObservation[] = [];
  let cursorUpdate: StreamCursorRecord | undefined;

  await withDaemon(
    root,
    async (client) => {
      const ack = await client.subscribeEvents({ scope: "all" });
      if (!ack.ok) {
        const cur = saved?.cursor ?? 0;
        observations.push(makeGap(capability, cur, cur, `subscribeEvents unavailable: ${ack.error.kind}`));
        return;
      }
      const watch = ack.value.scope;
      if (saved?.watch !== undefined && saved.watch !== watch) {
        observations.push(makeGap(capability, saved.cursor, saved.cursor, "daemon event subscription reset"));
      }
      const cursor = await collectDaemonEvents({
        iterator: client.events(),
        capability,
        observations,
        maxEvents,
        pollUntil: Math.min(limit.deadline, Date.now() + EVENT_POLL_MS),
        signal: limit.signal,
        startCursor: saved?.cursor ?? 0,
      });
      checkTime(limit);
      cursorUpdate = { run, capId: capability.id, source: capability.source, watch, cursor };
      if (shouldAutoSave) {
        store.saveStreamCursor(cursorUpdate);
      }
    },
    limit,
  );
  return { observations, ...(cursorUpdate !== undefined && { cursorUpdate }) };
}

/**
 * Polls an authenticated daemon stream (`subscribeEvents`, `process-events` or `channels`)
 * returning observations and cursor update so callers can commit both atomically.
 */
async function pollDaemonStreamBatch(root: string, options: ObserveStreamOptions): Promise<StreamPollBatch> {
  checkTime(options.limit);
  if (options.capability.source === "process-events") {
    return await pollProcessEvents(root, options);
  }
  const { capability, run, store } = options;
  if (capability.source === "daemon-events" || capability.source === "subscribeEvents") {
    return await pollDaemonEvents(root, options);
  }
  if (capability.source === "channels") {
    return await pollChannels(root, options);
  }
  const cursor = store.readStreamCursor(run, capability.id)?.cursor ?? 0;
  return { observations: [makeGap(capability, cursor, cursor, "Missing stream binding: " + capability.source)] };
}

/**
 * Polls an authenticated daemon stream (`subscribeEvents`, `process-events` or `channels`)
 * with durable cursor persistence and explicit gap reporting on reconnect or stream reset.
 */
async function observeDaemonStream(
  root: string,
  options: ObserveStreamOptions,
): Promise<readonly StreamObservation[]> {
  const batch = await pollDaemonStreamBatch(root, options);
  return batch.observations;
}

export type {
  ObserveStreamOptions,
  StreamCursorRecord,
  StreamCursorStore,
  StreamObservation,
  StreamPollBatch,
};
export { observeDaemonStream, pollDaemonStreamBatch };
