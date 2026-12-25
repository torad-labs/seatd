import { expect, test } from "bun:test";
import type { PipeControlOutcome } from "@seatd/protocol/pipe-control-wire";
import { controlLine, createLineStream, createSessionHarness } from "../acp/_acp-fake.ts";
import { createFakeAgy, questionOf, ROSTER_RESULT } from "../acp/_acp-fake-connection.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { AgentAnswer } from "../acp/acp.types.ts";
import { wireObject } from "../acp/acp-json.policy.ts";
import { runAcpSession } from "../acp/acp-session.service.ts";
import { askUserQuestionLine, createScene } from "./_pipe-question-scene.ts";
import { parseRecordedCorpus } from "./pipe-protocol-corpus.policy.ts";

/*
 * A question goes with the turn it was asked in, for the lines the programs write themselves: Claude's as recorded, and
 * `agy`'s as the translator writes them. A program that asked before any line of its turn would leave its question open.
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

/** What the translator writes for an `agy` whose turn begins with a question. */
async function agyLines(): Promise<readonly string[]> {
  const turn = Promise.withResolvers<AgentAnswer>();
  const agy = createFakeAgy((method, _params, self) => {
    if (method !== "prompt") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    self.emit(
      questionOf("call-1", [
        wireObject([
          ["question", QUESTION],
          ["options", ["This one", "That one"]],
          ["is_multi_select", false],
        ]),
      ]),
    );
    return turn.promise;
  });
  const { deps, emitted } = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  const written = (): string[] => emitted.map((line) => JSON.stringify(line));
  stdin.push(controlLine("init", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Design it" } });
  await waitUntil(() => written().some(isPermission), "the question asked");
  turn.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => written().some(isResult), "the turn over");
  stdin.end();
  await running;
  return written();
}

test("a question Claude or agy asks can be answered in its turn, and is gone with it", async () => {
  for (const [program, linesOf] of [
    ["claude", claudeLines],
    ["agy", agyLines],
  ] as const) {
    const lines = await linesOf();
    expect(await answeredAfter(lines, isPermission), program).toMatchObject({ ok: true });
    // `agy`'s translator withdraws an open question too, and the turn's end alone is enough.
    const unwithdrawn = lines.filter((line) => !line.includes('"control_cancel_request"'));
    expect(await answeredAfter(unwithdrawn, isResult), program).toMatchObject({
      ok: false,
      errorKind: "not-pending",
    });
  }
});
