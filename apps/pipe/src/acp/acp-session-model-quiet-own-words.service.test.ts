import { expect, test } from "bun:test";
import { desktopViewOf } from "./_acp-session-quiet-checks.ts";
import { runQuietModel } from "./_acp-session-quiet-model.ts";
import type { QuietOp } from "./_acp-session-quiet-ops.ts";

/*
 * `A_REPLY_THAT_REPEATS_UNRECORDED_WORDS` (`_acp-session-quiet-cases.ts`) with the first words said in a turn of `agy`'s
 * own that quiet ended (`ACP_QUIET_SEED=2113268966`, shrunk). `agy` says them, and quiet ends that turn before its
 * transcript records them. It then begins a call and says the same words again. `agy` writes every step to its
 * transcript in order, so the first record of those words is the ended turn's: Desktop goes on showing `agy` running,
 * as its call is, until the record of the second. Ending the turn at the first would show it idle while it works.
 */

const THE_ENDED_TURNS_WORDS_AGAIN: readonly QuietOp[] = [
  { kind: "user" },
  { kind: "finish", end: "end_turn" },
  { kind: "say", word: 0 },
  { kind: "quiet" },
  { kind: "update", update: "tool_call" },
  { kind: "say", word: 0 },
  { kind: "read" },
  { kind: "reply" },
  { kind: "quiet" },
];

/** What Desktop was last told before its input closes, and what broke. */
async function toldAfter(
  ops: readonly QuietOp[],
): Promise<{ readonly told: string | undefined; readonly broken: readonly string[] }> {
  const { broken, trace } = await runQuietModel(ops);
  const opsEnd = trace.findIndex((event) => event.kind === "ops_end");
  return { told: desktopViewOf(trace, opsEnd).told, broken };
}

test("the first record of words agy said in two turns is the ended turn's, and the open one runs on", async () => {
  expect(await toldAfter(THE_ENDED_TURNS_WORDS_AGAIN)).toEqual({ told: "running", broken: [] });
});

test.each([
  ["the record of its own words", [{ kind: "say", word: 0 }, { kind: "reply" }]],
  ["a person's Stop", [{ kind: "interrupt" }]],
] as const)("the open turn then ends at %s", async (_end, ops) => {
  expect(await toldAfter([...THE_ENDED_TURNS_WORDS_AGAIN, ...ops])).toEqual({ told: "idle", broken: [] });
});
