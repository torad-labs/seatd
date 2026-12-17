import type { JsonRpcChild } from "./_jsonrpc-child.ts";
import { awaiting, waitUntil } from "./acp/_acp-wait.ts";
import type { AcpAnswer, AcpConnection } from "./acp/acp.types.ts";
import { numberField, recordField } from "./acp/acp-json.policy.ts";
import type { JsonRecord } from "./acp/acp-json.types.ts";

/*
 * The JSON-RPC channel contract's frames and waits: each is for the event itself, with no clock of its own, so a
 * channel that leaves a request or its incoming stream hanging is ended by the runner's timeout, after saying on
 * stderr what hung (`_acp-wait.ts`).
 */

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

/** The answer to `request`; a request left hanging says which on stderr, and the runner's timeout ends the case. */
function settled(answer: Promise<AcpAnswer>, request: string): Promise<AcpAnswer> {
  return awaiting(answer, `request "${request}" to settle`);
}

function nextIncoming(connection: AcpConnection): Promise<IteratorResult<JsonRecord>> {
  return awaiting(connection.incoming()[Symbol.asyncIterator]().next(), "the incoming stream to move");
}

/** Reads the incoming stream as a session does, until it has seen `count` notifications or the stream ends. */
async function readNotifications(connection: AcpConnection, count: number): Promise<number[]> {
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

export { childHasRead, nextIncoming, notification, readNotifications, seqOf, settled };
