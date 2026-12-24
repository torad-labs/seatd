import { expect, test } from "bun:test";
import { answerLine, askLine, inModeScene, modesAfterSwitch, untilRead } from "./_pipe-mode-scene.ts";
import { until } from "./_pipe-scene.ts";

/*
 * A mode request counts by an answer that can be told to be its own. One sent without an id, or under an id the
 * program still owes an answer for, has no such answer: it counts as refused, so a bypass asked that way is never
 * the replacement's, and a move to plan asked that way still is. Answers that come out of order count in the order
 * the requests were asked. Each case reads the mode on the replacement's argv.
 */

const CONTEXT_ASK = '{"type":"control_request","request_id":"dup","request":{"subtype":"get_context_usage"}}';

function unnamedAsk(mode: string): string {
  return `{"type":"control_request","request":{"subtype":"set_permission_mode","mode":"${mode}"}}`;
}

/** Commit the switch only after the program has read the requests and Desktop has heard each answer. */
async function seededBy(
  launched: string,
  asked: readonly string[],
  answered: readonly string[] = [],
): Promise<readonly string[]> {
  return await inModeScene(launched, async ({ host, seen }) => {
    const [first] = host.started;
    host.send(`${asked.join("\n")}\n`);
    await untilRead(first, asked.at(-1) ?? "");
    for (const answer of answered) {
      first?.say(answer);
    }
    await until(() => answered.every((answer) => seen().includes(answer)), "Desktop was told each answer");
    return await modesAfterSwitch(host);
  });
}

test("a mode without a request id can only restrict the replacement", async () => {
  expect(await seededBy("default", [unnamedAsk("bypassPermissions")])).toEqual(["default"]);
  expect(await seededBy("default", [unnamedAsk("plan")])).toEqual(["plan"]);
});

test("success for another request cannot grant a bypass under the same open id", async () => {
  for (const [first, retained] of [
    [askLine("dup", "plan"), "plan"],
    [CONTEXT_ASK, "default"],
  ] as const) {
    const asked = [first, askLine("dup", "bypassPermissions")];
    const answered = [answerLine("dup", "success"), answerLine("dup", "error")];
    expect(await seededBy("default", asked, answered), first).toEqual([retained]);
  }
});

test("a later request accepted first stands over an earlier one refused after it", async () => {
  const asked = [askLine("m1", "plan"), askLine("m2", "default")];
  const answered = [answerLine("m2", "success"), answerLine("m1", "error")];
  expect(await seededBy("acceptEdits", asked, answered)).toEqual(["default"]);
});
