import type { ClientEvent } from "@seatd/client/seatd-client";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import {
  PROCESS_EVENTS_CAPABILITY,
  PROCESS_EVENTS_VERB,
  readProcessEventsReply,
  type ToldProcess,
} from "@seatd/protocol/process-events";
import type { StreamCapability } from "@seatd/workflow/capabilities";
import { withDaemon } from "./daemon-connection.adapter.ts";
import { checkTime, type Limit } from "./endpoint-wait.adapter.ts";

const PROCESS_POLL_MS = 250;
const EVENT_POLL_MS = 150;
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

interface ObserveStreamOptions {
  readonly run: string;
  readonly capability: StreamCapability;
  readonly store: StreamCursorStore;
  readonly limit: Limit;
  readonly rootPid?: number;
  readonly maxEvents?: number;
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

async function pollProcessEvents(
  root: string,
  options: ObserveStreamOptions,
): Promise<readonly StreamObservation[]> {
  const { run, capability, store, limit, rootPid = process.pid } = options;
  const saved = store.readStreamCursor(run, capability.id);
  const observations: StreamObservation[] = [];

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
      const { watch, next, events } = reply.value;
      if (saved?.watch !== undefined && saved.watch !== watch) {
        observations.push(
          makeGap(capability, saved.cursor, next, "daemon restarted or process-events watch reset"),
        );
      }
      let baseCursor = 0;
      if (saved !== undefined && saved.watch === watch) {
        baseCursor = saved.cursor;
      }
      let offset = 0;
      for (const entry of events) {
        offset += 1;
        observations.push({
          kind: "event",
          capId: capability.id,
          source: capability.source,
          cursor: baseCursor + offset,
          eventKind: entry.kind,
          payload: processPayloadOf(entry),
        });
      }
      store.saveStreamCursor({ run, capId: capability.id, source: capability.source, watch, cursor: next });
    },
    limit,
  );
  return observations;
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
    if (observations.length >= maxEvents || Date.now() >= pollUntil || signal.aborted) {
      return cursor;
    }
    const remaining = Math.max(1, pollUntil - Date.now());
    const nextEvent = await Promise.race([
      iterator.next(),
      Bun.sleep(remaining).then(() => ({ done: true as const, value: undefined })),
    ]);
    if (nextEvent.done || nextEvent.value === undefined) {
      return cursor;
    }
    const updated = cursor + 1;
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

async function pollDaemonEvents(
  root: string,
  options: ObserveStreamOptions,
): Promise<readonly StreamObservation[]> {
  const { run, capability, store, limit, maxEvents = DEFAULT_MAX_EVENTS } = options;
  const saved = store.readStreamCursor(run, capability.id);
  const observations: StreamObservation[] = [];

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
      store.saveStreamCursor({ run, capId: capability.id, source: capability.source, watch, cursor });
    },
    limit,
  );
  return observations;
}

/**
 * Polls an authenticated daemon stream (`subscribeEvents`, `process-events`, `channels`, or `task-signals`)
 * with durable cursor persistence and explicit gap reporting on reconnect or stream reset.
 */
async function observeDaemonStream(
  root: string,
  options: ObserveStreamOptions,
): Promise<readonly StreamObservation[]> {
  checkTime(options.limit);
  if (options.capability.source === "process-events") {
    return await pollProcessEvents(root, options);
  }
  return await pollDaemonEvents(root, options);
}

export type { ObserveStreamOptions, StreamCursorRecord, StreamCursorStore, StreamObservation };
export { observeDaemonStream };
