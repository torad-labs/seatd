import { expect, test } from "bun:test";
import type { SessionRecordStore } from "../acp/acp.types.ts";
import { ownedRecord } from "../acp/acp-owned-record.service.ts";
import { openCodexInput } from "./codex-process-io.adapter.ts";

/*
 * Unit tests for `codex-process-io.adapter.ts`: `ownedRecord` recovers from a transient write failure instead of
 * permanently poisoning its promise chain, and `openCodexInput` tolerates a locked reader during forced shutdown.
 */

test("ownedRecord rejects a transient write error without poisoning subsequent writes or removal", async () => {
  const written: { readonly isBusy: boolean; readonly sessionId: string }[] = [];
  let isRemoved = false;
  let attempts = 0;
  const store: SessionRecordStore = {
    write: (input: { readonly isBusy: boolean; readonly sessionId: string }): Promise<void> => {
      attempts += 1;
      if (attempts === 1) {
        return Promise.reject(new Error("transient EBUSY"));
      }
      written.push(input);
      return Promise.resolve();
    },
    remove: (): Promise<void> => {
      isRemoved = true;
      return Promise.resolve();
    },
  };
  const record = ownedRecord(store);
  await expect(record.write({ isBusy: true, sessionId: "s-1" })).rejects.toThrow("transient EBUSY");
  await record.write({ isBusy: false, sessionId: "s-1" });
  await record.remove();
  await record.write({ isBusy: true, sessionId: "s-2" });

  expect(written).toEqual([{ isBusy: false, sessionId: "s-1" }]);
  expect(isRemoved).toBe(true);
});

test("openCodexInput disposal does not throw when a forced shutdown aborts while a read is still pending", async () => {
  const cancelGate = Promise.withResolvers<void>();
  const stream = new ReadableStream<Uint8Array>({
    pull(): Promise<void> {
      return cancelGate.promise;
    },
    cancel(): Promise<void> {
      return cancelGate.promise;
    },
  });
  const controller = new AbortController();
  let pendingRead: Promise<IteratorResult<string>> | undefined;
  expect(() => {
    using input = openCodexInput(stream, controller.signal);
    const iterator = input.lines[Symbol.asyncIterator]();
    pendingRead = iterator.next();
    controller.abort();
  }).not.toThrow();
  cancelGate.resolve();
  expect((await pendingRead)?.done).toBe(true);
});
