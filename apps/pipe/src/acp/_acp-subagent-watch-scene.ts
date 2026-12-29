import { fixtureBrainOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import type { JsonRecord, SubagentStepEvent } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * The scene of the subagent transcript watcher's integration tests: a disposable home whose brain holds real
 * `transcript.jsonl` files, a spawn of a subagent, and the bounded wait for what the watcher
 * draws from them.
 */

const POLL_MS = 20;
/** The watcher's half-second clock, and half a second for a loaded machine. */
const DRAWN_WITHIN_MS = 1000;
const LOOK_MS = 10;
const REVIEW_PROMPT = "Review the changes";

// bunfig runs these cases concurrently; each one removes only its own home.
function subagentFixture(): { readonly home: string; readonly brain: string } & AsyncDisposable {
  const home = `/tmp/seatd-subagent-watch-${crypto.randomUUID()}`;
  return {
    home,
    brain: fixtureBrainOf(home),
    [Symbol.asyncDispose]: async (): Promise<void> => {
      await Bun.$`rm -rf ${home}`.quiet();
    },
  };
}

/** Whether `predicate` comes to hold within the bound a step is drawn in. */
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

/** Whether `steps` comes to hold `count` steps within that bound. */
function drawnWithin(steps: readonly SubagentStepEvent[], count: number): Promise<boolean> {
  return holdsWithin((): boolean => steps.length >= count);
}

/** The `invoke_subagent` call `agy` makes to start a reviewer. */
function spawnForReview(toolCallId: string): JsonRecord {
  return {
    sessionUpdate: "tool_call",
    toolCallId,
    name: "invoke_subagent",
    rawInput: wireObject([
      ["Prompt", REVIEW_PROMPT],
      ["Role", "Reviewer"],
    ]),
  };
}

/** A reviewer's transcript: its prompt, then one planner step for each of `steps`. */
async function writeReview(brain: string, id: string, ...steps: string[]): Promise<void> {
  const lines = [
    { type: "USER_INPUT", content: REVIEW_PROMPT },
    ...steps.map((thinking) => ({ type: "PLANNER_RESPONSE", thinking })),
  ];
  await Bun.write(
    `${brain}/${id}/.system_generated/logs/transcript.jsonl`,
    `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
  );
}

export { drawnWithin, holdsWithin, POLL_MS, REVIEW_PROMPT, spawnForReview, subagentFixture, writeReview };
