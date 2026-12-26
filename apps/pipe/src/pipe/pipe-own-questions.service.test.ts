import { expect, test } from "bun:test";
import { askUserQuestionLine, createScene, desktopReplyLine } from "./_pipe-question-scene.ts";

/*
 * A question the launcher itself asks on Desktop's card: either Desktop or `seatd answer` settles it, it outlives the
 * program's turn and the program, and no answer to it reaches a program.
 */

const REQUEST_ID = /"request_id":"(?<id>[^"]+)"/u;
const QUESTION = {
  header: "Switch",
  question: "Switch now?",
  options: [
    { label: "Wait", description: "Later." },
    { label: "Switch now", description: "At once." },
  ],
};

function requestIdOf(line: string | undefined): string {
  return REQUEST_ID.exec(line ?? "")?.groups?.id ?? "";
}

test("seatd answer settles the launcher's question, closes the card and gives no program the answer", async () => {
  for (const [answer, expected] of [
    [{ answers: { "Switch now?": "Switch now" } }, ["Switch now"]],
    [{ deny: true }, []],
  ] as const) {
    const scene = createScene();
    const heard: (readonly string[])[] = [];
    scene.tracker.ask(QUESTION, (picked) => heard.push(picked));
    const requestId = requestIdOf(scene.toDesktop[0]);
    scene.openTurn.onChildLine('{"type":"result","subtype":"success"}');
    scene.tracker.onChildLine('{"type":"result","subtype":"success"}');
    scene.tracker.onChildReplaced();
    const outcome = await scene.tracker.answer({ id: "c-1", kind: "answerQuestion", ...answer });
    expect(outcome).toMatchObject({ id: "c-1", ok: true, requestId });
    expect(heard).toEqual([[...expected]]);
    expect(scene.toChild).toEqual([]);
    expect(scene.toDesktop.at(-1)).toContain("control_cancel_request");
    expect(await scene.tracker.answer({ id: "c-2", kind: "answerQuestion", ...answer })).toMatchObject({
      ok: false,
      errorKind: "not-pending",
    });
  }
});

test("Desktop's answers to the launcher's question are the launcher's, late and declined ones too; the program's still go on", () => {
  const scene = createScene();
  const heard: (readonly string[])[] = [];
  const withdraw = scene.tracker.ask(QUESTION, (picked) => heard.push(picked));
  const requestId = requestIdOf(scene.toDesktop[0]);
  const line = askUserQuestionLine({
    requestId: "req-q1",
    toolUseId: "toolu_q1",
    questions: [{ question: "Which model?" }],
  });
  scene.openTurn.onChildLine(line);
  scene.tracker.onChildLine(line);
  expect(scene.tracker.tryInterceptStdin(desktopReplyLine("req-q1", "allow"))).toBe(false);
  expect(scene.tracker.tryInterceptStdin(desktopReplyLine(requestId, "deny"))).toBe(true);
  expect(scene.tracker.tryInterceptStdin(desktopReplyLine(requestId, "deny"))).toBe(true);
  expect(heard).toEqual([[]]);
  const told = scene.toDesktop.length;
  withdraw();
  expect(scene.toDesktop).toHaveLength(told);
});

test("with a question of the program's open too, an answer has to name which one it is for", async () => {
  const scene = createScene();
  const heard: (readonly string[])[] = [];
  scene.tracker.ask(QUESTION, (picked) => heard.push(picked));
  const requestId = requestIdOf(scene.toDesktop[0]);
  const line = askUserQuestionLine({
    requestId: "req-q1",
    toolUseId: "toolu_q1",
    questions: [{ question: "Which model?" }],
  });
  scene.tracker.onChildLine(line);
  const answers = { "Switch now?": "Wait" };
  expect(await scene.tracker.answer({ id: "c-1", kind: "answerQuestion", answers })).toMatchObject({
    ok: false,
    errorKind: "refused",
  });
  await scene.tracker.answer({ id: "c-2", kind: "answerQuestion", answers, toolUseId: requestId });
  expect(heard).toEqual([["Wait"]]);
  expect(scene.toChild).toEqual([]);
});
