import { expect, test } from "bun:test";
import { testsOn } from "@seatd/host/_platform-tests";
import type { AgyState } from "../adapters/agy-state/agy-state.adapter.ts";
import { REVIEW_PROMPT, subagentFixture, writeReview } from "./_acp-subagent-watch-scene.ts";
import type { SubagentStepEvent } from "./acp.types.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { createSubagentWatchPort } from "./acp-subagent-watch.adapter.ts";

/*
 * How a followed subagent's transcript is read where the host's watches tell of writes: on the watch, with a slow
 * backstop behind it, and on the old clock wherever a watch cannot be made or has been let go.
 */

const DRAWN_WITHIN_MS = 1000;
const LOOK_MS = 10;
const NEVER_MS = 60_000;
const SHORT_MS = 20;
/** Long enough that the search the rebind starts at once has not yet timed out. */
const DISCOVERY_MS = 300;
const CONVERSATION = "watched-reviewer";

/** Whether `predicate` comes to hold within the bound. */
async function holdsWithin(predicate: () => boolean): Promise<boolean> {
  const started = performance.now();
  while (performance.now() - started < DRAWN_WITHIN_MS) {
    if (predicate()) {
      return true;
    }
    await Bun.sleep(LOOK_MS);
  }
  return false;
}

function drawnWithin(steps: readonly SubagentStepEvent[], count: number): Promise<boolean> {
  return holdsWithin((): boolean => steps.length >= count);
}

/** `agy` whose transcript watch is made as `watchOf` says, every other read its own. */
function withWatch(agy: AgyState, watchOf: AgyState["watchTranscript"]): AgyState {
  return { ...agy, watchTranscript: watchOf };
}

/** Writes the review's steps one by one; true when each was drawn in time, and none twice. */
async function stepsDrawn(
  timing: { readonly pollMs: number; readonly backstopMs?: number },
  agyOf: (agy: AgyState) => AgyState,
): Promise<boolean> {
  await using fixture = subagentFixture();
  const thoughts = ["first step"];
  await writeReview(fixture.brain, CONVERSATION, ...thoughts);
  const steps: SubagentStepEvent[] = [];
  const agy = agyOf(createTranslatorAgyState(fixture.home, "session"));
  const watcher = createSubagentWatchPort(agy, { ...timing, canSeeWrites: true }).watch({
    taskId: "review-task",
    prompt: REVIEW_PROMPT,
    parentSessionId: "parent-conversation",
    mcpServerNames: () => [],
    onStep: (step: SubagentStepEvent): void => {
      steps.push(step);
    },
  });
  try {
    watcher.bindConversationId(CONVERSATION);
    let isDrawn = await drawnWithin(steps, 1);
    for (const step of ["second step", "third step"]) {
      thoughts.push(step);
      await writeReview(fixture.brain, CONVERSATION, ...thoughts);
      isDrawn &&= await drawnWithin(steps, thoughts.length);
    }
    await Bun.sleep(SHORT_MS);
    return isDrawn && steps.length === thoughts.length;
  } finally {
    watcher.stop();
  }
}

testsOn("linux", () => {
  test("each step is drawn on the watch alone, once", async () => {
    expect(await stepsDrawn({ pollMs: NEVER_MS }, (agy: AgyState): AgyState => agy)).toBe(true);
  });
});

test("a watch that cannot be made leaves the transcript on the old clock", async () => {
  const failing = (agy: AgyState): AgyState =>
    withWatch(agy, () => Promise.reject(new Error("no watches left")));
  expect(await stepsDrawn({ pollMs: SHORT_MS, backstopMs: NEVER_MS }, failing)).toBe(true);
});

test("a watch that goes quiet without an error is read past by the backstop", async () => {
  const quiet = (agy: AgyState): AgyState =>
    withWatch(agy, () => Promise.resolve({ close: (): void => undefined }));
  expect(await stepsDrawn({ pollMs: NEVER_MS, backstopMs: SHORT_MS }, quiet)).toBe(true);
});

test("a conversation given back after a watch held it is searched for again on the old clock", async () => {
  await using fixture = subagentFixture();
  await writeReview(fixture.brain, CONVERSATION, "first step");
  const agy = withWatch(createTranslatorAgyState(fixture.home, "session"), () =>
    Promise.resolve({ close: (): void => undefined }),
  );
  const port = createSubagentWatchPort(agy, {
    pollMs: SHORT_MS,
    backstopMs: NEVER_MS,
    discoveryTimeoutMs: DISCOVERY_MS,
    canSeeWrites: true,
  });
  const steps: SubagentStepEvent[] = [];
  let hasTimedOut = false;
  const watcher = port.watch({
    taskId: "review-task",
    prompt: REVIEW_PROMPT,
    parentSessionId: "parent-conversation",
    mcpServerNames: () => [],
    // Every transcript is a sibling's, so the search can only end at its timeout.
    isConversationClaimed: (): boolean => true,
    onDiscoveryTimeout: (): void => {
      hasTimedOut = true;
    },
    onStep: (step: SubagentStepEvent): void => {
      steps.push(step);
    },
  });
  try {
    watcher.bindConversationId(CONVERSATION);
    expect(await drawnWithin(steps, 1)).toBe(true);
    watcher.bindConversationId(undefined);
    expect(await holdsWithin((): boolean => hasTimedOut)).toBe(true);
  } finally {
    watcher.stop();
  }
});
