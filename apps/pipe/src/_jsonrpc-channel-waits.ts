import type { JsonRpcChild } from "./_jsonrpc-child.ts";
import { awaiting, waitUntil } from "./acp/_acp-wait.ts";
import { numberField, recordField } from "./acp/acp-json.policy.ts";
import type { JsonRecord } from "./acp/acp-json.types.ts";
import type { CodexAnswer, CodexRpc } from "./codex/codex-connection.types.ts";

/*
 * The JSON-RPC channel contract's frames and waits. What a child is to say or read is waited for as the event itself,
 * with no clock of its own (`_acp-wait.ts`). The one bound kept is a property of the contract, not a wait for
 * readiness: a request or an incoming stream of a channel that has ended settles promptly, which is what
 * `endsPromptly` and `incomingEndsPromptly` hold.
 */

/**
 * How long a channel that has ended (its child gone, its stdin closed, or itself closed) may take to settle what it
 * owes: an ended request answers `ended` and the incoming stream is done. A channel that leaves either hanging breaks
 * its promise to the session above it, however long the case is given.
 */
const ENDED_SETTLES_WITHIN_MS = 2000;

function seqOf(frame: JsonRecord | undefined): number | undefined {
  return numberField(recordField(frame, "params"), "seq");
}

function notification(seq: number): JsonRecord {
  return { jsonrpc: "2.0", method: "progress", params: { seq } };
}

/** Waits until the child has read this many frames. */
function childHasRead(child: JsonRpcChild, count: number): Promise<void> {
  return waitUntil(() => child.received().length === count, `the child to read ${count} frames`);
}

/** What `pending` settles to, or a failure saying what hung if it is still pending after `ENDED_SETTLES_WITHIN_MS`. */
async function withinEndedBound<T>(pending: Promise<T>, hung: string): Promise<T> {
  const bound = Promise.withResolvers<T>();
  const timer = setTimeout(
    () => bound.reject(new Error(`${hung} past ${ENDED_SETTLES_WITHIN_MS}ms`)),
    ENDED_SETTLES_WITHIN_MS,
  );
  try {
    return await Promise.race([pending, bound.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/** The answer an ended channel owes `request`: it settles within `ENDED_SETTLES_WITHIN_MS`. */
function endsPromptly(answer: Promise<CodexAnswer>, request: string): Promise<CodexAnswer> {
  return withinEndedBound(answer, `request "${request}" of an ended channel never settled`);
}

/** The next of an ended channel's incoming stream, which is done: it settles within `ENDED_SETTLES_WITHIN_MS`. */
function incomingEndsPromptly(connection: Pick<CodexRpc, "incoming">): Promise<IteratorResult<JsonRecord>> {
  return withinEndedBound(
    connection.incoming()[Symbol.asyncIterator]().next(),
    "the incoming stream of an ended channel never moved",
  );
}

/** The answer a child gives `request`; a request left hanging says which on stderr, and the runner's timeout ends the case. */
function settled(answer: Promise<CodexAnswer>, request: string): Promise<CodexAnswer> {
  return awaiting(answer, `request "${request}" to settle`);
}

function nextIncoming(connection: Pick<CodexRpc, "incoming">): Promise<IteratorResult<JsonRecord>> {
  return awaiting(connection.incoming()[Symbol.asyncIterator]().next(), "the incoming stream to move");
}

/** Reads the incoming stream as a session does, until it has seen `count` notifications or the stream ends. */
async function readNotifications(connection: Pick<CodexRpc, "incoming">, count: number): Promise<number[]> {
  const seen: number[] = [];
  while (seen.length < count) {
    const next = await nextIncoming(connection);
    if (next.done === true) {
      return seen;
    }
    seen.push(seqOf(next.value) ?? -1);
  }
  return seen;
}

export {
  childHasRead,
  endsPromptly,
  incomingEndsPromptly,
  nextIncoming,
  notification,
  readNotifications,
  seqOf,
  settled,
};
