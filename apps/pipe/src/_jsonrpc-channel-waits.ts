import type { JsonRpcChild } from "./_jsonrpc-child.ts";
import type { AcpAnswer, AcpConnection } from "./acp/acp.types.ts";
import { numberField, recordField } from "./acp/acp-json.policy.ts";
import type { JsonRecord } from "./acp/acp-json.types.ts";

/*
 * The JSON-RPC channel contract's frames and waits: every wait is bounded, so a channel that leaves a request or its
 * incoming stream hanging fails the case with what hung instead of timing the whole test out.
 */

/** How long a channel may take to settle what is outstanding once its child can no longer answer. */
const SETTLE_MS = 2000;
const POLL_MS = 2;

function seqOf(frame: JsonRecord | undefined): number | undefined {
  return numberField(recordField(frame, "params"), "seq");
}

function notification(seq: number): JsonRecord {
  return { jsonrpc: "2.0", method: "progress", params: { seq } };
}

/** Waits until the condition holds, failing with what was awaited once the settle budget is spent. */
async function until(condition: () => boolean, awaited: string): Promise<void> {
  const deadline = Date.now() + SETTLE_MS;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`still waiting for ${awaited}`);
    }
    await Bun.sleep(POLL_MS);
  }
}

/** Waits until the child has read this many frames. */
function childHasRead(child: JsonRpcChild, count: number): Promise<void> {
  return until(() => child.received().length === count, `the child to read ${count} frames`);
}

/** What the promise settles to, or a failure saying what hung if it is still pending past the settle budget. */
async function withinSettle<T>(pending: Promise<T>, hung: string): Promise<T> {
  const budget = Promise.withResolvers<T>();
  const budgetTimer = setTimeout(() => budget.reject(new Error(`${hung} past ${SETTLE_MS}ms`)), SETTLE_MS);
  try {
    return await Promise.race([pending, budget.promise]);
  } finally {
    clearTimeout(budgetTimer);
  }
}

function settled(answer: Promise<AcpAnswer>, request: string): Promise<AcpAnswer> {
  return withinSettle(answer, `request "${request}" never settled`);
}

function nextIncoming(connection: AcpConnection): Promise<IteratorResult<JsonRecord>> {
  return withinSettle(
    connection.incoming()[Symbol.asyncIterator]().next(),
    "the incoming stream never moved",
  );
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
