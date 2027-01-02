import { expect, test } from "bun:test";
import { POLL_MS, REVIEW_PROMPT, subagentFixture, writeReview } from "./_acp-subagent-watch-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { SubagentStepEvent, SubagentWatcher, SubagentWatchPort } from "./acp.types.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { createSubagentWatchPort } from "./acp-subagent-watch.adapter.ts";

/*
 * Integration test for `acp-subagent-discovery.adapter.ts`: over real `transcript.jsonl` files under a temporary
 * brain, a transcript is followed by its prompt only when it can be no other spawn's, and one `agy` names is followed
 * whatever else quotes the same words.
 */

const DISCOVERY_TIMEOUT_MS = 80;
/** Polls enough for a watcher that would follow a transcript by its prompt to have done so. */
const POLLS_WATCHED = 4;

interface Followed {
  readonly watcher: SubagentWatcher;
  /** The conversations the watcher found by prompt. */
  readonly discovered: readonly string[];
  /** The steps drawn under the spawn. */
  readonly summaries: readonly string[];
  hasGivenUp(): boolean;
}

/** One spawn of the review prompt, watched. */
function follow(port: SubagentWatchPort, isClaimed: (id: string) => boolean): Followed {
  const discovered: string[] = [];
  const summaries: string[] = [];
  let isOver = false;
  const watcher = port.watch({
    taskId: crypto.randomUUID(),
    prompt: REVIEW_PROMPT,
    parentSessionId: "parent-0",
    mcpServerNames: () => [],
    isConversationClaimed: isClaimed,
    onConversationId: (id: string): void => {
      discovered.push(id);
    },
    onDiscoveryTimeout: (): void => {
      isOver = true;
    },
    onStep: (step: SubagentStepEvent): void => {
      summaries.push(step.summary);
    },
  });
  return { watcher, discovered, summaries, hasGivenUp: (): boolean => isOver };
}

const unclaimed = (): boolean => false;

test("two transcripts quoting one prompt are both left unfollowed until agy names one", async () => {
  await using fixture = subagentFixture();
  await writeReview(fixture.brain, "sub-one", "One works");
  await writeReview(fixture.brain, "sub-two", "Two works");
  // `agy` has created this one's file and written nothing yet: the search reads past it, and still gives up.
  await Bun.write(`${fixture.brain}/sub-empty/.system_generated/logs/transcript.jsonl`, "");
  const port = createSubagentWatchPort(createTranslatorAgyState(fixture.home), {
    pollMs: POLL_MS,
    discoveryTimeoutMs: DISCOVERY_TIMEOUT_MS,
  });
  const spawn = follow(port, unclaimed);
  await waitUntil(() => spawn.hasGivenUp(), "the search to give up");
  expect(spawn.discovered).toEqual([]);
  expect(spawn.summaries).toEqual([]);

  spawn.watcher.bindConversationId("sub-two");
  await waitUntil(() => spawn.summaries.length > 0);
  spawn.watcher.stop();
  expect(spawn.summaries).toEqual(["Two works"]);
});

test("two spawns of the same words follow nothing by prompt while neither is named, and the one left follows what only it can own", async () => {
  await using fixture = subagentFixture();
  await writeReview(fixture.brain, "sub-one", "One works");
  const port = createSubagentWatchPort(createTranslatorAgyState(fixture.home), {
    pollMs: POLL_MS,
  });
  const claimed = new Set<string>();
  const isClaimed = (id: string): boolean => claimed.has(id);
  const first = follow(port, isClaimed);
  const second = follow(port, isClaimed);
  await Bun.sleep(POLL_MS * POLLS_WATCHED);
  expect(first.discovered).toEqual([]);
  expect(second.discovered).toEqual([]);
  expect([...first.summaries, ...second.summaries]).toEqual([]);

  claimed.add("sub-one");
  first.watcher.bindConversationId("sub-one");
  await writeReview(fixture.brain, "sub-two", "Two works");
  await waitUntil(() => first.summaries.length > 0 && second.summaries.length > 0);
  first.watcher.stop();
  second.watcher.stop();
  expect(first.summaries).toEqual(["One works"]);
  expect(second.discovered).toEqual(["sub-two"]);
  expect(second.summaries).toEqual(["Two works"]);
});

test("a spawn that ended with no conversation known leaves a transcript of its words to no later spawn", async () => {
  await using fixture = subagentFixture();
  const port = createSubagentWatchPort(createTranslatorAgyState(fixture.home), {
    pollMs: POLL_MS,
    discoveryTimeoutMs: DISCOVERY_TIMEOUT_MS,
  });
  follow(port, unclaimed).watcher.stop();
  await writeReview(fixture.brain, "sub-late", "Late works");
  const next = follow(port, unclaimed);
  await waitUntil(() => next.hasGivenUp(), "the search to give up");
  expect(next.discovered).toEqual([]);
  expect(next.summaries).toEqual([]);

  next.watcher.bindConversationId("sub-late");
  await waitUntil(() => next.summaries.length > 0);
  next.watcher.stop();
  expect(next.summaries).toEqual(["Late works"]);
});
