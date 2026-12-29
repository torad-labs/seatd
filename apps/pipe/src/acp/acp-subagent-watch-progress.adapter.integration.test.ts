import { expect, test } from "bun:test";
import { drawnWithin, REVIEW_PROMPT, subagentFixture, writeReview } from "./_acp-subagent-watch-scene.ts";
import type { SubagentStepEvent } from "./acp.types.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { createSubagentWatchPort } from "./acp-subagent-watch.adapter.ts";

/*
 * A subagent `agy` names is drawn as it works, on a host whose watches tell of no write inside a file: each planner
 * step it writes reaches the parent's row within the watcher's half-second clock and a margin, at the watcher's own
 * timings, not a test's.
 */

const TEST_MS = 30_000;
const CONVERSATION = "named-reviewer";

test(
  "a named subagent's steps are drawn within the clock where watches cannot see writes",
  async () => {
    await using fixture = subagentFixture();
    const thoughts = ["first step"];
    await writeReview(fixture.brain, CONVERSATION, ...thoughts);
    const steps: SubagentStepEvent[] = [];
    // The production timings: no poll interval or discovery bound is given.
    const port = createSubagentWatchPort(createTranslatorAgyState(fixture.home), { canSeeWrites: false });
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
      expect(await drawnWithin(steps, thoughts.length)).toBe(true);
      for (const step of ["second step", "third step"]) {
        thoughts.push(step);
        await writeReview(fixture.brain, CONVERSATION, ...thoughts);
        expect(await drawnWithin(steps, thoughts.length), step).toBe(true);
      }
    } finally {
      watcher.stop();
    }
  },
  TEST_MS,
);
