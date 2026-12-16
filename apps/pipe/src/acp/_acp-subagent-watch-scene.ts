import { fixtureBrainOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import type { JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * The scene of the subagent transcript watcher's integration tests: a disposable home whose brain holds real
 * `transcript.jsonl` files, a spawn of a subagent, and the wait for what the watcher draws from them.
 */

const POLL_MS = 20;
const WAIT_STEP_MS = 10;
const MAX_WAIT_ATTEMPTS = 100;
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

async function waitFor(predicate: () => boolean, attempt = 0): Promise<void> {
  if (predicate() || attempt >= MAX_WAIT_ATTEMPTS) {
    return;
  }
  await Bun.sleep(WAIT_STEP_MS);
  await waitFor(predicate, attempt + 1);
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

export { POLL_MS, REVIEW_PROMPT, spawnForReview, subagentFixture, waitFor, writeReview };
