import { describe, expect, test } from "bun:test";
import { wireObject } from "../acp/acp-json.policy.ts";
import { askUserQuestionLine, createScene, desktopReplyLine, TURN_LINE } from "./_pipe-question-scene.ts";
import { createRelay } from "./pipe-relay.service.ts";

describe("QuestionTracker allow flow", () => {
  test("answers sole pending question, cancels on Desktop, and drops late Desktop reply", async () => {
    const scene = createScene();
    const promptLine = askUserQuestionLine({
      requestId: "req-q1",
      toolUseId: "toolu_q1",
      questions: [{ question: "Which model?" }],
    });
    scene.openTurn.onChildLine(promptLine);
    scene.tracker.onChildLine(promptLine);

    const outcome = await scene.tracker.answer({
      id: "ctrl-1",
      kind: "answerQuestion",
      answers: { "Which model?": "Gemini 4 Carbon" },
      annotations: { "Which model?": { notes: "fast" } },
    });
    expect(outcome).toEqual({
      id: "ctrl-1",
      ok: true,
      requestId: "req-q1",
      toolUseId: "toolu_q1",
      behavior: "allow",
    });
    expect(JSON.parse(scene.toChild[0] ?? "")).toEqual({
      type: "control_response",
      response: {
        subtype: "success",
        ...wireObject([["request_id", "req-q1"]]),
        response: {
          behavior: "allow",
          updatedInput: {
            questions: [{ question: "Which model?" }],
            answers: { "Which model?": "Gemini 4 Carbon" },
            annotations: { "Which model?": { notes: "fast" } },
          },
          ...wireObject([["toolUseID", "toolu_q1"]]),
        },
      },
    });
    expect(scene.toDesktop).toEqual([
      JSON.stringify({ type: "control_cancel_request", ...wireObject([["request_id", "req-q1"]]) }),
    ]);

    const lateReply = desktopReplyLine("req-q1", "deny");
    expect(scene.tracker.tryInterceptStdin(lateReply)).toBe(true);
    expect(scene.tracker.tryInterceptStdin(lateReply)).toBe(false);
  });
});

const bareQuestion = JSON.stringify({
  type: "control_request",
  ...wireObject([["request_id", "req-bare"]]),
  request: {
    subtype: "can_use_tool",
    ...wireObject([["tool_name", "AskUserQuestion"]]),
    input: { questions: [] },
  },
});

describe("QuestionTracker disambiguation and deny", () => {
  test("a tool id or a bare request id selects just its listed question and only a real tool id is echoed", async () => {
    const scene = createScene();
    scene.tracker.onChildLine(
      askUserQuestionLine({ requestId: "req-1", toolUseId: "toolu_1", questions: [{ question: "Q1" }] }),
    );
    scene.tracker.onChildLine(
      askUserQuestionLine({ requestId: "req-2", toolUseId: "toolu_2", questions: [{ question: "Q2" }] }),
    );
    scene.tracker.onChildLine(bareQuestion);
    const ambiguous = await scene.tracker.answer({ id: "c-amb", kind: "answerQuestion", deny: true });
    expect(ambiguous).toMatchObject({
      ok: false,
      errorKind: "refused",
      reason: expect.stringContaining("toolu_1, toolu_2, req-bare"),
    });

    const deny = (toolUseId: string): ReturnType<typeof scene.tracker.answer> =>
      scene.tracker.answer({ id: "c-deny", kind: "answerQuestion", toolUseId, deny: true });
    const denied = await deny("toolu_2");
    expect(denied).toEqual({
      id: "c-deny",
      ok: true,
      requestId: "req-2",
      toolUseId: "toolu_2",
      behavior: "deny",
    });
    expect(await deny("req-bare")).toMatchObject({ ok: true, requestId: "req-bare" });
    const rejection = { behavior: "deny", message: "The user declined to answer these questions." };
    const reply = (id: string, response: object): Record<string, unknown> => ({
      type: "control_response",
      response: { subtype: "success", ...wireObject([["request_id", id]]), response },
    });
    expect(scene.toChild.map((line) => JSON.parse(line))).toEqual([
      reply("req-2", { ...rejection, ...wireObject([["toolUseID", "toolu_2"]]) }),
      reply("req-bare", rejection),
    ]);
    expect(scene.toDesktop).toEqual(
      ["req-2", "req-bare"].map((id) =>
        JSON.stringify({ type: "control_cancel_request", ...wireObject([["request_id", id]]) }),
      ),
    );
  });
});

describe("QuestionTracker not-pending transitions", () => {
  test("only the current unanswered turn can receive an answer", async () => {
    const scene = createScene();
    expect(
      await scene.tracker.answer({
        id: "c1",
        kind: "answerQuestion",
        toolUseId: "toolu_missing",
        deny: true,
      }),
    ).toMatchObject({ ok: false, errorKind: "not-pending" });

    scene.openTurn.onChildLine(TURN_LINE);
    scene.tracker.onChildLine(
      askUserQuestionLine({ requestId: "req-desk", toolUseId: "toolu_desk", questions: [{ question: "Q" }] }),
    );
    expect(scene.tracker.tryInterceptStdin(desktopReplyLine("req-desk", "allow"))).toBe(false);
    expect(
      await scene.tracker.answer({ id: "c2", kind: "answerQuestion", toolUseId: "toolu_desk", deny: true }),
    ).toMatchObject({ ok: false, errorKind: "not-pending" });

    scene.tracker.onChildLine(
      askUserQuestionLine({ requestId: "req-swap", toolUseId: "toolu_swap", questions: [{ question: "Q" }] }),
    );
    scene.tracker.onChildReplaced();
    expect(await scene.tracker.answer({ id: "c3", kind: "answerQuestion", deny: true })).toMatchObject({
      ok: false,
      errorKind: "not-pending",
    });
    scene.tracker.onChildLine(
      askUserQuestionLine({ requestId: "req-old", toolUseId: "toolu_old", questions: [{ question: "Q" }] }),
    );
    scene.tracker.onChildLine(JSON.stringify({ type: "result", subtype: "error_during_execution" }));
    expect(await scene.tracker.answer({ id: "c1", kind: "answerQuestion", deny: true })).toMatchObject({
      ok: false,
      errorKind: "not-pending",
    });
    expect(scene.toChild).toEqual([]);
    expect(scene.toDesktop).toEqual([]);

    scene.tracker.onChildLine(
      askUserQuestionLine({ requestId: "req-new", toolUseId: "toolu_new", questions: [{ question: "Q" }] }),
    );
    expect(await scene.tracker.answer({ id: "c2", kind: "answerQuestion", deny: true })).toMatchObject({
      ok: true,
      requestId: "req-new",
    });
    scene.tracker.onChildLine(JSON.stringify({ type: "result", subtype: "success" }));
    expect(scene.tracker.tryInterceptStdin(desktopReplyLine("req-new", "allow"))).toBe(true);
  });
});

describe("QuestionTracker prompt lifetime", () => {
  test("an answer still queued when the program that asked is replaced never reaches its replacement", async () => {
    const written: string[] = [];
    const relay = createRelay({
      write: (bytes: Uint8Array): void => {
        written.push(new TextDecoder().decode(bytes));
      },
      end: (): void => undefined,
    });
    const scene = createScene();
    scene.tracker.bindInsert((line: string, isCurrent: () => boolean) => relay.insert(line, isCurrent));
    scene.tracker.onChildLine(
      askUserQuestionLine({ requestId: "req-q", toolUseId: "toolu_q", questions: [{ question: "Q" }] }),
    );
    const answering = scene.tracker.answer({
      id: "c1",
      kind: "answerQuestion",
      answers: { "Which model?": "A" },
    });
    scene.tracker.onChildReplaced();
    const caller = Promise.withResolvers<void>();
    const pumping = relay.pump(
      (async function* callerInput(): AsyncGenerator<Uint8Array> {
        yield new TextEncoder().encode("first\n");
        await caller.promise;
      })(),
    );
    expect(await answering).toMatchObject({ ok: false, errorKind: "not-pending" });
    expect(written.join("")).toBe("first\n");
    caller.resolve();
    await pumping;
  });
});
