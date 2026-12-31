import type { StreamCapability } from "@seatd/program/capabilities";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { readWaitForResult } from "@seatd/protocol/verb-channels";
import { withDaemon } from "./daemon-connection.adapter.ts";
import { checkTime } from "./endpoint-wait.adapter.ts";
import type { ObserveStreamOptions, StreamObservation, StreamPollBatch } from "./stream-observer.types.ts";

const DEFAULT_MAX_EVENTS = 16;
const MIN_NAMESPACE_SEGMENTS = 2;
const MIN_RIG_SIGNAL_SEGMENTS = 3;

interface GapDetail {
  readonly reason: string;
  readonly eventKind: string;
}

function channelPayloadOf(
  channel: string,
  options: { readonly cursor: number; readonly at: number },
): JsonObject {
  const segments = channel.split(".");
  let namespace = "";
  if (segments.length >= MIN_NAMESPACE_SEGMENTS) {
    namespace = segments[0] ?? "";
  }
  let topic = channel;
  let signal = "signaled";
  if (segments[0] === "rig" && segments.length >= MIN_RIG_SIGNAL_SEGMENTS) {
    topic = segments.slice(1, -1).join(".");
    signal = segments.at(-1) ?? "signaled";
  } else if (segments[0] === "rig" && segments.length === MIN_NAMESPACE_SEGMENTS) {
    topic = segments[1] ?? channel;
  } else if (segments.length >= MIN_NAMESPACE_SEGMENTS) {
    topic = segments.slice(0, -1).join(".");
    signal = segments.at(-1) ?? "signaled";
  }
  return {
    channel,
    namespace,
    topic,
    signal,
    segments,
    cursor: options.cursor,
    at: options.at,
  };
}

function makeGap(
  capability: StreamCapability,
  fromCursor: number,
  toCursor: number,
  detail: string | GapDetail,
): StreamObservation {
  const gap = { kind: "gap", capId: capability.id, source: capability.source, fromCursor, toCursor } as const;
  if (typeof detail === "string") {
    return { ...gap, reason: detail };
  }
  return { ...gap, ...detail };
}

// waitFor transfers the signal on socket write. Only a confirmed empty reply
// can release a read without committing an observation and its cursor.
async function receiveChannels(
  root: string,
  options: ObserveStreamOptions,
  batch: {
    readonly cursor: number;
    readonly observations: StreamObservation[];
    readonly channelReadIds: string[];
  },
): Promise<void> {
  const { cursor, observations, channelReadIds: ids } = batch;
  const { run, capability, store, limit, maxEvents = DEFAULT_MAX_EVENTS } = options;
  const { id: capId, source } = capability;
  await withDaemon(
    root,
    async (client) => {
      const channels = capability.events.values();
      async function receive(channel: string): Promise<boolean> {
        checkTime(limit);
        const id = crypto.randomUUID();
        const position = cursor + observations.length + 1;
        store.beginChannelRead({ run, capId, read: { id, channel, cursor: position } });
        const reply = await client.call("waitFor", {
          args: { channel, timeoutMs: 0 },
          read: readWaitForResult,
        });
        if (!reply.ok || reply.value.channel !== channel) {
          let reason = "unexpected channel";
          if (!reply.ok) {
            reason = `Channel unavailable: ${reply.error.kind}`;
          }
          ids.push(id);
          observations.push(makeGap(capability, position - 1, position, { reason, eventKind: channel }));
          return false;
        }
        if (reply.value.isSignaled) {
          ids.push(id);
          observations.push({
            kind: "event",
            capId,
            source,
            cursor: position,
            eventKind: channel,
            payload: channelPayloadOf(channel, { cursor: position, at: Date.now() }),
          });
        } else {
          store.finishChannelRead(id);
        }
        return observations.length < maxEvents;
      }
      async function pollNext(): Promise<void> {
        const next = channels.next();
        if (!next.done && (await receive(next.value))) {
          await pollNext();
        }
      }
      await pollNext();
    },
    limit,
  );
}

async function pollChannels(root: string, options: ObserveStreamOptions): Promise<StreamPollBatch> {
  const { run, capability, store } = options;
  const { id: capId, source } = capability;
  const cursor = store.readStreamCursor(run, capId)?.cursor ?? 0;
  const pending = store.pendingChannelReads(run, capId);
  const observations = pending.map((read) =>
    makeGap(capability, read.cursor - 1, read.cursor, {
      reason: `Channel ${read.channel}: delivery uncertain after interrupted waitFor`,
      eventKind: read.channel,
    }),
  );
  const channelReadIds = pending.map((read) => read.id);
  if (pending.length === 0) {
    await receiveChannels(root, options, { cursor, observations, channelReadIds });
  }
  const cursorUpdate = { run, capId, source, cursor: cursor + observations.length, channelReadIds };
  return { observations, cursorUpdate };
}

export { DEFAULT_MAX_EVENTS, makeGap, pollChannels };
