import type { StreamCapability } from "@seatd/program/capabilities";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import {
  PROCESS_EVENTS_CAPABILITY,
  PROCESS_EVENTS_VERB,
  readProcessEventsReply,
  type ToldProcess,
} from "@seatd/protocol/process-events";
import { withDaemon } from "./daemon-connection.adapter.ts";
import { checkTime } from "./endpoint-wait.adapter.ts";
import { DEFAULT_MAX_EVENTS, makeGap, pollChannels } from "./stream-channels.adapter.ts";
import type {
  ObserveStreamOptions,
  StreamCursorRecord,
  StreamCursorStore,
  StreamObservation,
  StreamPollBatch,
} from "./stream-observer.types.ts";

import {
  releaseDaemonStreams as closeSubscriptions,
  pollDaemonEvents,
} from "./stream-subscription.adapter.ts";

const PROCESS_POLL_MS = 250;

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
      if (reply.value.coverage === "none") {
        const cur = saved?.cursor ?? 0;
        observations.push(makeGap(capability, cur, cur, "this host tells the daemon of no processes"));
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

/** Return observations and their cursor together for an atomic commit. */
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
  return {
    observations: [makeGap(capability, cursor, cursor, `Missing stream binding: ${capability.source}`)],
  };
}

/** Poll an authenticated stream with durable cursors and explicit gaps on reset. */
async function observeDaemonStream(
  root: string,
  options: ObserveStreamOptions,
): Promise<readonly StreamObservation[]> {
  const batch = await pollDaemonStreamBatch(root, options);
  return batch.observations;
}

function releaseDaemonStreams(store: StreamCursorStore, run?: string): void {
  closeSubscriptions(store, run);
}

export type {
  ChannelRead,
  StreamCursorRecord,
  StreamCursorStore,
  StreamObservation,
  StreamPollBatch,
} from "./stream-observer.types.ts";

export { observeDaemonStream, pollDaemonStreamBatch, releaseDaemonStreams };
