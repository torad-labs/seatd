import type { JsonRecord, JsonValue } from "../acp/acp.types.ts";
import {
  type CodexChannel,
  type CodexChannelEdges,
  closeCodexChannel,
  type PendingRequest,
  reportChannelMessage,
  startDrains,
  writeChannelJson,
} from "./codex-channel-io.adapter.ts";
import type { CodexAnswer, CodexRpc } from "./codex-connection.types.ts";

/*
 * Stdio JSON-RPC subprocess channel for `seatd-pipe --codex`: bounds every request and adapts requests,
 * notifications and responses to `CodexRpc`. While something Codex asked is still open, a request is given its time
 * again: Codex may answer it only once the person has answered (`thread/start` waits for a connector's question).
 */

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

function requestChannel(
  channel: CodexChannel,
  request: { readonly method: string; readonly params: JsonRecord },
): Promise<CodexAnswer> {
  if (channel.isEnded) {
    return Promise.resolve({ kind: "ended" });
  }
  const id = channel.nextId;
  channel.nextId += 1;
  const deferred = Promise.withResolvers<CodexAnswer>();
  const entry: PendingRequest = { deferred, timer: undefined };
  const giveTime = (): void => {
    entry.timer = setTimeout(() => {
      if (channel.openAsks.size > 0) {
        giveTime();
        return;
      }
      channel.pending.delete(id);
      reportChannelMessage(
        channel,
        `seatd-pipe --codex: RPC "${request.method}" timed out after ${channel.requestTimeoutMs}ms`,
      );
      entry.deferred.resolve({ kind: "ended" });
      closeCodexChannel(channel);
    }, channel.requestTimeoutMs);
    entry.timer.unref();
  };
  if (channel.requestTimeoutMs > 0) {
    giveTime();
  }
  channel.pending.set(id, entry);
  if (!writeChannelJson(channel, { jsonrpc: "2.0", id, ...request })) {
    channel.pending.delete(id);
    clearTimeout(entry.timer);
    return Promise.resolve({ kind: "ended" });
  }
  return deferred.promise;
}

function connectionOfChannel(channel: CodexChannel): CodexRpc {
  return {
    request: (method: string, params: JsonRecord): Promise<CodexAnswer> =>
      requestChannel(channel, { method, params }),
    post: (method: string, params: JsonRecord): number | undefined => {
      const id = channel.nextId;
      channel.nextId += 1;
      if (!writeChannelJson(channel, { jsonrpc: "2.0", id, method, params })) {
        return undefined;
      }
      return id;
    },
    notify: (method: string, params: JsonRecord): boolean =>
      writeChannelJson(channel, { jsonrpc: "2.0", method, params }),
    respond: (id: JsonValue, result: JsonRecord): boolean => {
      channel.openAsks.delete(id);
      return writeChannelJson(channel, { jsonrpc: "2.0", id, result });
    },
    refuse: (id: JsonValue, failure: { readonly code: number; readonly message: string }): boolean => {
      channel.openAsks.delete(id);
      return writeChannelJson(channel, {
        jsonrpc: "2.0",
        id,
        error: { code: failure.code, message: failure.message },
      });
    },
    incoming: (): AsyncIterable<JsonRecord> => ({
      [Symbol.asyncIterator]: (): AsyncIterator<JsonRecord> => ({
        next: (): Promise<IteratorResult<JsonRecord>> => {
          const buffered = channel.queue.shift();
          if (buffered !== undefined) {
            return Promise.resolve({ value: buffered, done: false });
          }
          if (channel.isEnded) {
            return Promise.resolve({ value: undefined, done: true });
          }
          const nextWaiter = Promise.withResolvers<IteratorResult<JsonRecord>>();
          channel.waiter = nextWaiter;
          return nextWaiter.promise;
        },
      }),
    }),
    lastWords: (): string => channel.stderrTail,
    close: (): void => closeCodexChannel(channel),
    exited: channel.edges.exited,
  };
}

function createCodexChannel(edges: CodexChannelEdges): CodexRpc {
  const channel: CodexChannel = {
    edges,
    encoder: new TextEncoder(),
    pending: new Map(),
    openAsks: new Set(),
    queue: [],
    requestTimeoutMs: edges.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    writeChain: Promise.resolve(),
    exitGraceTimer: undefined,
    waiter: undefined,
    isEnded: false,
    isClosed: false,
    nextId: 1,
    stderrTail: "",
  };
  startDrains(channel);
  return connectionOfChannel(channel);
}

export { createCodexChannel };
