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
const WAIT_LIMIT = 100;
const encoder = new TextEncoder();

async function waitUntil(predicate: () => boolean, attempts = WAIT_LIMIT): Promise<void> {
  if (predicate() || attempts <= 0) {
    return;
  }
  await Bun.sleep(FAST_POLL_MS);
  await waitUntil(predicate, attempts - 1);
}

function stubAgy(overrides: {
  readonly listTranscriptIds?: AgyState["listTranscriptIds"];
  readonly statTranscript?: AgyState["statTranscript"];
  readonly readTranscript?: AgyState["readTranscript"];
  readonly watchTranscript?: AgyState["watchTranscript"];
}): AgyState {
  return {
    canRead: true,
    resolveOutside: (): Promise<string | undefined> => Promise.resolve(undefined),
    ruleRealPath: () => Promise.resolve(undefined),
    readRule: () => Promise.resolve(undefined),
    readMcpConfig: () => Promise.resolve(undefined),
    readCatalog: () => Promise.resolve(undefined),
    listCatalogServers: () => Promise.resolve([]),
    listTranscriptIds: overrides.listTranscriptIds ?? ((): Promise<readonly string[]> => Promise.resolve([])),
    statTranscript: overrides.statTranscript ?? ((): Promise<undefined> => Promise.resolve(undefined)),
    readTranscript: overrides.readTranscript ?? ((): Promise<undefined> => Promise.resolve(undefined)),
    readFullTranscriptTail: () => Promise.resolve(undefined),
    watchTranscript: overrides.watchTranscript ?? ((): Promise<undefined> => Promise.resolve(undefined)),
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

test("subagent watcher catches unexpected poll errors without leaking rejections", async () => {
  const discoveryGate = Promise.withResolvers<readonly string[]>();
  const line = `${JSON.stringify({ type: "PLANNER_RESPONSE", thinking: "Bound immediately" })}\n`;
  const bytes = encoder.encode(line);
  let listCalls = 0;
  let readCalls = 0;
  const watcher = createSubagentWatchPort(
    stubAgy({
      listTranscriptIds: () => {
        listCalls += 1;
        if (listCalls === 1) {
          return discoveryGate.promise;
        }
        return Promise.reject(new Error("brain directory unreadable"));
      },
      readTranscript: (id: string) => {
        if (id === "sub-bound") {
          readCalls += 1;
          if (readCalls === 1) {
            return Promise.reject(new Error("transient read failure"));
          }
          return Promise.resolve({ bytes, from: 0, size: bytes.byteLength });
        }
        return Promise.resolve(undefined);
      },
    }),
    { pollMs: LONG_POLL_MS },
  ).watch({
    taskId: "sub-race",
    prompt: "Check race",
    parentSessionId: "parent-1",
    mcpServerNames: () => [],
    onStep: (): void => undefined,
  });
  try {
    await waitUntil(() => listCalls === 1);
    watcher.bindConversationId("sub-bound");
    discoveryGate.resolve([]);
    await waitUntil(() => readCalls === 1);
    expect(readCalls).toBe(1);
  } finally {
    watcher.stop();
  }
});

test("subagent watcher immediately re-polls when bindConversationId arrives during in-flight discovery", async () => {
  const fastGate = Promise.withResolvers<readonly string[]>();
  const line = `${JSON.stringify({ type: "PLANNER_RESPONSE", thinking: "Bound immediately" })}\n`;
  const bytes = encoder.encode(line);
  let fastListCalls = 0;
  const fastSteps: SubagentStepEvent[] = [];
  const fastWatcher = createSubagentWatchPort(
    stubAgy({
      listTranscriptIds: () => {
        fastListCalls += 1;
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
      fastSteps.push(step);
    },
  });
  try {
    await waitUntil(() => fastListCalls === 1);
    fastWatcher.bindConversationId("sub-fast");
    fastGate.resolve([]);
    await waitUntil(() => fastSteps.length === 1);
    expect(fastSteps[0]?.summary).toBe("Bound immediately");
  } finally {
    fastWatcher.stop();
  }
});
