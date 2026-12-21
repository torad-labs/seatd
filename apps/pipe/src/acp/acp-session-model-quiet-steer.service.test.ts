import { expect, test } from "bun:test";
import { desktopViewOf } from "./_acp-session-quiet-checks.ts";
import { runQuietModel } from "./_acp-session-quiet-model.ts";
import { A_STEER_BEFORE_A_REPLY_THAT_REPEATS_UNRECORDED_WORDS } from "./_acp-session-quiet-steer-cases.ts";

/*
 * A message steered into a person's turn belongs to that turn: the words the turn said before it still await their
 * record once the turn ends, as they do with no steer (`acp-session-model-quiet.service.test.ts`).
 */

test("agy's own reply that repeats the words of an ended turn a message was steered into is read as their record: the turn stays running until a person's message", async () => {
  const open = await runQuietModel(A_STEER_BEFORE_A_REPLY_THAT_REPEATS_UNRECORDED_WORDS);
  const opsEnd = open.trace.findIndex((event) => event.kind === "ops_end");
  expect(open.broken).toEqual([]);
  expect(desktopViewOf(open.trace.slice(0, opsEnd)).told).toBe("running");
  const ended = await runQuietModel([
    ...A_STEER_BEFORE_A_REPLY_THAT_REPEATS_UNRECORDED_WORDS,
    { kind: "user" },
  ]);
  expect(ended.broken).toEqual([]);
});
