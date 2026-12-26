import { expect, test } from "bun:test";
import type { AgyState } from "../adapters/agy-state/agy-state.adapter.ts";
import type { SubagentStepEvent, WakeupTranscriptStep } from "./acp.types.ts";
import { createSubagentWatchPort } from "./acp-subagent-watch.adapter.ts";
import { createWakeupWatchPort } from "./acp-wakeup-watch.adapter.ts";

/*
 * Resilience tests for `acp-wakeup-watch.adapter.ts` and `acp-subagent-watch.adapter.ts`:
 * - unexpected stat/watch errors in wakeup watcher never leak unhandled rejections or poison `pollChain`;
 * - unexpected errors in subagent watcher `pollOnce` are caught cleanly;
 * - `bindConversationId` during an in-flight discovery poll triggers an immediate re-poll via `hasPendingPoll`.
 */

const LONG_POLL_MS = 60_000;
const FAST_POLL_MS = 10;
const encoder = new TextEncoder();

function stubAgy(overrides: {
  readonly listTranscriptIds?: AgyState["listTranscriptIds"];
  readonly statTranscript?: AgyState["statTranscript"];
  readonly readTranscript?: AgyState["readTranscript"];
  readonly watchTranscript?: AgyState["watchTranscript"];
}): AgyState {
  const { statTranscript, readTranscript, watchTranscript } = overrides;
  const transcript = {
    statTranscript: statTranscript ?? ((): Promise<undefined> => Promise.resolve(undefined)),
    readTranscript: readTranscript ?? ((): Promise<undefined> => Promise.resolve(undefined)),
    watchTranscript: watchTranscript ?? ((): Promise<undefined> => Promise.resolve(undefined)),
  };
  return {
    ...transcript,
    whole: transcript,
    resolveOutside: (): Promise<string | undefined> => Promise.resolve(undefined),
    ruleRealPath: () => Promise.resolve(undefined),
    readRule: () => Promise.resolve(undefined),
    readMcpConfig: () => Promise.resolve(undefined),
    readCatalog: () => Promise.resolve(undefined),
    listCatalogServers: () => Promise.resolve([]),
    readTaskLogTail: () => Promise.resolve(undefined),
    readUnreadMessages: () => Promise.resolve([]),
    listTranscriptIds: overrides.listTranscriptIds ?? ((): Promise<readonly string[]> => Promise.resolve([])),
    readFullTranscriptTail: () => Promise.resolve(undefined),
    retryPasswordStore: () => Promise.resolve(false),
  };
}

test("wakeup watcher recovers after watchTranscript and statTranscript throw without poisoning pollChain or replaying history", async () => {
  const historical = `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "Old history" })}\n`;
  const fresh = `${JSON.stringify({ type: "PLANNER_RESPONSE", content: "Recovered step" })}\n`;
  let fileBytes = encoder.encode(historical);
  let failStat = true;
  let failWatch = true;
  const agy = stubAgy({
    watchTranscript: () => {
      if (failWatch) {
        failWatch = false;
        return Promise.reject(new Error("inotify limit reached"));
      }
      return Promise.resolve(undefined);
    },
    statTranscript: () => {
      if (failStat) {
        failStat = false;
        return Promise.reject(new Error("transient stat failure"));
      }
      return Promise.resolve({ size: fileBytes.byteLength, mtimeMs: Date.now(), ino: 1, dev: 1 });
    },
    readTranscript: (_sessionId: string, range: Parameters<AgyState["readTranscript"]>[1]) => {
      let from = 0;
      if ("from" in range) {
        ({ from } = range);
      }
      return Promise.resolve({ bytes: fileBytes.subarray(from), from, size: fileBytes.byteLength });
    },
  });

  const steps: WakeupTranscriptStep[] = [];
  const watcher = createWakeupWatchPort(agy, { pollMs: LONG_POLL_MS }).watch({
    agySessionId: "conv-err",
    onStep: (step: WakeupTranscriptStep): void => {
      steps.push(step);
    },
  });
  try {
    // First resume fails statTranscript transiently; it must NOT replay historical content from offset 0.
    await watcher.resumeFromEnd();
    // Next poll retries baseline cleanly at end of historical file.
    await watcher.pollNow?.();
    expect(steps).toEqual([]);
    // New content appended after baseline recovery is emitted normally.
    fileBytes = encoder.encode(`${historical}${fresh}`);
    await watcher.pollNow?.();
    expect(steps).toEqual([
      { kind: "planner", thinking: "", content: "Recovered step", toolCalls: [], usage: undefined },
    ]);
  } finally {
    watcher.stop();
  }
});

test("an append while the first wakeup is delivered is not lost or replayed", async () => {
  let notify: (() => void) | undefined;
  const complete = Promise.withResolvers<void>();
  const line = (content: string): string => `${JSON.stringify({ type: "PLANNER_RESPONSE", content })}\n`;
  let bytes = encoder.encode("");
  const agy = stubAgy({
    watchTranscript: (_id: string, callbacks: Parameters<AgyState["watchTranscript"]>[1]) => {
      notify = callbacks.onEvent;
      return Promise.resolve({ close: (): void => undefined });
    },
    statTranscript: () => Promise.resolve({ size: bytes.byteLength, mtimeMs: Date.now(), ino: 1, dev: 1 }),
    readTranscript: (_id: string, range: Parameters<AgyState["readTranscript"]>[1]) => {
      let from = 0;
      if ("from" in range) {
        ({ from } = range);
      }
      return Promise.resolve({ bytes: bytes.subarray(from), from });
    },
  });
  const events: WakeupTranscriptStep[] = [];
  const watcher = createWakeupWatchPort(agy, { pollMs: LONG_POLL_MS }).watch({
    agySessionId: "wakeup",
    onStep: (step: WakeupTranscriptStep): void => {
      events.push(step);
      if (events.length === 1) {
        bytes = encoder.encode(`${line("one")}${line("two")}`);
        notify?.();
      } else {
        complete.resolve();
      }
    },
  });
  try {
    await watcher.resumeFromEnd();
    bytes = encoder.encode(line("one"));
    if (notify === undefined) {
      throw new Error("the transcript is not watched");
    }
    notify();
    await complete.promise;
    await watcher.pollNow?.();
    expect(events).toMatchObject([
      { kind: "planner", content: "one" },
      { kind: "planner", content: "two" },
    ]);
  } finally {
    watcher.stop();
  }
});

test("a stalled discovery and a transient read error do not lose an authoritative subagent bind", async () => {
  const discovery = Promise.withResolvers<readonly string[]>();
  const delivered = Promise.withResolvers<SubagentStepEvent>();
  const bytes = encoder.encode(`${JSON.stringify({ type: "PLANNER_RESPONSE", thinking: "Recovered" })}\n`);
  let isUnreadable = true;
  const agy = stubAgy({
    listTranscriptIds: () => discovery.promise,
    readTranscript: (id: string, range: Parameters<AgyState["readTranscript"]>[1]) => {
      if (id !== "sub-bound" || !("from" in range) || range.from !== 0) {
        return Promise.resolve(undefined);
      }
      if (isUnreadable) {
        isUnreadable = false;
        return Promise.reject(new Error("transient read failure"));
      }
      return Promise.resolve({ bytes, from: 0 });
    },
  });
  const watcher = createSubagentWatchPort(agy, { pollMs: FAST_POLL_MS }).watch({
    taskId: "sub-race",
    prompt: "Check race",
    parentSessionId: "parent-1",
    mcpServerNames: () => [],
    onStep: (step: SubagentStepEvent): void => delivered.resolve(step),
  });
  try {
    // Hold discovery over a poll interval, then release it with a newer authoritative binding.
    await Bun.sleep(FAST_POLL_MS * 2);
    watcher.bindConversationId("sub-bound");
    discovery.resolve([]);
    expect((await delivered.promise).summary).toBe("Recovered");
  } finally {
    watcher.stop();
  }
});

test("subagent watcher immediately re-polls when bindConversationId arrives during in-flight discovery", async () => {
  const fastGate = Promise.withResolvers<readonly string[]>();
  const line = `${JSON.stringify({ type: "PLANNER_RESPONSE", thinking: "Bound immediately" })}\n`;
  const bytes = encoder.encode(line);
  const started = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<SubagentStepEvent>();
  const fastWatcher = createSubagentWatchPort(
    stubAgy({
      listTranscriptIds: () => {
        started.resolve();
        return fastGate.promise;
      },
      readTranscript: (id: string) => {
        if (id === "sub-fast") {
          return Promise.resolve({ bytes, from: 0, size: bytes.byteLength });
        }
        return Promise.resolve(undefined);
      },
    }),
    { pollMs: LONG_POLL_MS },
  ).watch({
    taskId: "sub-fast-task",
    prompt: "Fast race",
    parentSessionId: "parent-1",
    mcpServerNames: () => [],
    onStep: (step: SubagentStepEvent): void => {
      delivered.resolve(step);
    },
  });
  try {
    await started.promise;
    fastWatcher.bindConversationId("sub-fast");
    fastGate.resolve([]);
    expect((await delivered.promise).summary).toBe("Bound immediately");
  } finally {
    fastWatcher.stop();
  }
});
