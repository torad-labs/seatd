import { expect, test } from "bun:test";
import type { PipeControlOutcome } from "@seatd/protocol/pipe-control-wire";
import { askUserQuestionLine, createScene } from "./_pipe-question-scene.ts";
import { parseRecordedCorpus } from "./pipe-protocol-corpus.policy.ts";

/*
 * A question goes with the turn it was asked in, for the lines Claude writes itself, as recorded. A program that asked
 * before any line of its turn would leave its question open.
 */

const CORPUS_PATH = "fixtures/desktop-cli-protocol/desktop-session.corpus.jsonl";
const QUESTION = "Which one?";

const isPermission = (line: string): boolean => line.includes('"can_use_tool"');
const isResult = (line: string): boolean => line.includes('"type":"result"');

/** What `seatd answer` is told with the program's lines up to and with the first one that `isLast`. */
async function answeredAfter(
  lines: readonly string[],
  isLast: (line: string) => boolean,
): Promise<PipeControlOutcome> {
  const { openTurn, tracker } = createScene();
  for (const line of lines.slice(0, lines.findIndex(isLast) + 1)) {
    openTurn.onChildLine(line);
  }
  const outcome = await tracker.answer({
    id: "answer-1",
    kind: "answerQuestion",
    answers: { [QUESTION]: "This one" },
  });
  tracker.stop();
  return outcome;
}

/** Claude's lines up to its first turn's result, with a question in place of the first leave it asked for. */
async function claudeLines(): Promise<readonly string[]> {
  const lines = parseRecordedCorpus(await Bun.file(CORPUS_PATH).text())
    .filter(({ dir }) => dir === "cli->app")
    .map(({ frame }) => JSON.stringify(frame));
  const asked = lines.findIndex(isPermission);
  return lines.with(
    asked,
    askUserQuestionLine({ requestId: "ask", toolUseId: "tool", questions: [{ question: QUESTION }] }),
  );
}

test("a question Claude asks can be answered in its turn, and is gone with it", async () => {
  const lines = await claudeLines();
  expect(await answeredAfter(lines, isPermission)).toMatchObject({ ok: true });
  // The turn's end alone is enough: no line withdraws the question first.
  const unwithdrawn = lines.filter((line) => !line.includes('"control_cancel_request"'));
  expect(await answeredAfter(unwithdrawn, isResult)).toMatchObject({ ok: false, errorKind: "not-pending" });
});
