import { expect, test } from "bun:test";
import { testsOn } from "@seatd/host/_platform-tests";
import { REVIEW_PROMPT, subagentFixture, writeReview } from "./_acp-subagent-watch-scene.ts";
import type { SubagentStepEvent } from "./acp.types.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { createSubagentWatchPort } from "./acp-subagent-watch.adapter.ts";

/*
 * A subagent `agy` names is drawn as it works: each planner step it writes reaches the parent's row within the
 * watcher's old half-second clock and a margin, at the watcher's own timings, not a test's. Where the host's watches
 * tell of a write inside a file (Linux) the watcher may wake on the write; elsewhere it keeps its clock. The bound
 * holds either way, so the test says how soon a step is drawn, not how.
 */

/** The watcher's old half-second clock, and half a second for a loaded machine. */
const DRAWN_WITHIN_MS = 1000;
const LOOK_MS = 10;
const STEPS = 3;
const TEST_MS = 30_000;
const CONVERSATION = "named-reviewer";

/** Waits for `steps` to reach `count`; how long it took, or undefined past the bound. */
async function drawnWithin(steps: readonly SubagentStepEvent[], count: number): Promise<number | undefined> {
  const started = performance.now();
  while (performance.now() - started < DRAWN_WITHIN_MS) {
    if (steps.length >= count) {
      return performance.now() - started;
    }
    await Bun.sleep(LOOK_MS);
  }
  return undefined;
}

/** How long each of the steps `agy` writes took to be drawn, undefined for one not drawn within the bound. */
async function drawTimes(canSeeWrites: boolean): Promise<readonly (number | undefined)[]> {
  await using fixture = subagentFixture();
  const thoughts = ["first step"];
  await writeReview(fixture.brain, CONVERSATION, ...thoughts);
  const steps: SubagentStepEvent[] = [];
  // The production timings: no poll interval or discovery bound is given.
  const port = createSubagentWatchPort(createTranslatorAgyState(fixture.home, "session"), { canSeeWrites });
  const watcher = port.watch({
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
    const times = [await drawnWithin(steps, 1)];
    for (let step = 2; step <= STEPS; step += 1) {
      thoughts.push(`step ${step}`);
      await writeReview(fixture.brain, CONVERSATION, ...thoughts);
      times.push(await drawnWithin(steps, step));
    }
    return times;
  } finally {
    watcher.stop();
  }
}

test(
  "a named subagent's steps are drawn within the old clock where watches cannot see writes",
  async () => {
    const times = await drawTimes(false);
    expect(times).toHaveLength(STEPS);
    expect(times).not.toContain(undefined);
  },
  TEST_MS,
);

testsOn("linux", () => {
  test(
    "a named subagent's steps are drawn within the old clock where watches see writes",
    async () => {
      const times = await drawTimes(true);
      expect(times).toHaveLength(STEPS);
      expect(times).not.toContain(undefined);
    },
    TEST_MS,
  );
});
