import { describe, expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import type { DesktopRecord } from "./pipe-desktop.port.ts";
import { createOpenTurnWatch, type OpenTurnWatch } from "./pipe-open-turn.service.ts";
import { DEFAULT_DENY_MESSAGE } from "./pipe-questions.policy.ts";
import { createQuestionTracker, type QuestionTracker } from "./pipe-questions.service.ts";
import { createRelay } from "./pipe-relay.service.ts";
import { createStdoutRelay } from "./pipe-stdout-relay.service.ts";

function wireOf(
  entries: Parameters<typeof pipeBindings.process.desktop.startSession.wireObject>[0],
): DesktopRecord {
  return pipeBindings.process.desktop.startSession.wireObject(entries);
}

function askUserQuestionLine(input: {
  readonly requestId: string;
  readonly toolUseId: string;
  readonly questions: readonly { readonly question: string }[];
}): string {
  return JSON.stringify({
    type: "control_request",
    ...wireOf([["request_id", input.requestId]]),
    request: {
      subtype: "can_use_tool",
      ...wireOf([
        ["tool_name", "AskUserQuestion"],
        ["tool_use_id", input.toolUseId],
      ]),
      input: { questions: input.questions },
    },
  });
}

function desktopReplyLine(requestId: string, behavior: "allow" | "deny"): string {
  return JSON.stringify({
    type: "control_response",
    response: { subtype: "success", ...wireOf([["request_id", requestId]]), response: { behavior } },
  });
}

interface QuestionScene {
  readonly tracker: QuestionTracker;
  readonly toDesktop: string[];
  readonly toChild: string[];
  readonly openTurn: OpenTurnWatch;
}

function createScene(): QuestionScene {
  const decoder = new TextDecoder();
  const toDesktop: string[] = [];
  const toChild: string[] = [];
  const stdout = createStdoutRelay((bytes: Uint8Array): void => {
    for (const line of decoder.decode(bytes).split("\n")) {
      if (line.length > 0) {
        toDesktop.push(line);
      }
    }
  });
  const openTurn = createOpenTurnWatch(stdout, { frames: pipeBindings.process.desktop.frames });
  const tracker = createQuestionTracker({
    bridge: pipeBindings.process.desktop.startSession,
    frames: pipeBindings.process.desktop.frames,
    stdout,
    openTurn,
  });
  tracker.bindInsert((line: string) => {
    toChild.push(line);
    return Promise.resolve("written");
  });
  return { tracker, toDesktop, toChild, openTurn };
}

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
        ...wireOf([["request_id", "req-q1"]]),
        response: {
          behavior: "allow",
          updatedInput: {
            questions: [{ question: "Which model?" }],
            answers: { "Which model?": "Gemini 4 Carbon" },
            annotations: { "Which model?": { notes: "fast" } },
          },
          ...wireOf([["toolUseID", "toolu_q1"]]),
        },
      },
    });
    expect(scene.toDesktop).toEqual([
      JSON.stringify({ type: "control_cancel_request", ...wireOf([["request_id", "req-q1"]]) }),
    ]);

    const lateReply = desktopReplyLine("req-q1", "deny");
    expect(scene.tracker.tryInterceptStdin(lateReply)).toBe(true);
    expect(scene.tracker.tryInterceptStdin(lateReply)).toBe(false);
  });
});

describe("QuestionTracker disambiguation and deny", () => {
  test("refuses ambiguous prompt without toolUseId and denies matched prompt by toolUseId", async () => {
    const scene = createScene();
    scene.tracker.onChildLine(
      askUserQuestionLine({ requestId: "req-1", toolUseId: "toolu_1", questions: [{ question: "Q1" }] }),
    );
    scene.tracker.onChildLine(
      askUserQuestionLine({ requestId: "req-2", toolUseId: "toolu_2", questions: [{ question: "Q2" }] }),
    );

    const ambiguous = await scene.tracker.answer({ id: "c-amb", kind: "answerQuestion", deny: true });
    expect(ambiguous).toMatchObject({
      ok: false,
      errorKind: "refused",
      reason: expect.stringContaining("toolu_1"),
    });

    const denied = await scene.tracker.answer({
      id: "c-deny",
      kind: "answerQuestion",
      toolUseId: "toolu_2",
      deny: true,
    });
    expect(denied).toEqual({
      id: "c-deny",
      ok: true,
      requestId: "req-2",
      toolUseId: "toolu_2",
      behavior: "deny",
    });
    expect(JSON.parse(scene.toChild[0] ?? "")).toEqual({
      type: "control_response",
      response: {
        subtype: "success",
        ...wireOf([["request_id", "req-2"]]),
        response: {
          behavior: "deny",
          message: DEFAULT_DENY_MESSAGE,
          ...wireOf([["toolUseID", "toolu_2"]]),
        },
      },
    });
    expect(scene.toDesktop).toEqual([
      JSON.stringify({ type: "control_cancel_request", ...wireOf([["request_id", "req-2"]]) }),
    ]);
  });
});

describe("QuestionTracker not-pending transitions", () => {
  test("returns not-pending when empty, Desktop answered first, or child swapped", async () => {
    const scene = createScene();
    expect(
      await scene.tracker.answer({
        id: "c1",
        kind: "answerQuestion",
        toolUseId: "toolu_missing",
        deny: true,
      }),
    ).toMatchObject({ ok: false, errorKind: "not-pending" });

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
  });
});

describe("QuestionTracker prompt lifetime", () => {
  test("a turn's result ends its questions, and the next question is answered without naming it", async () => {
    const scene = createScene();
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
  });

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

describe("QuestionTracker wire shape", () => {
  test("an answer to a request that named no tool use names none either", async () => {
    const scene = createScene();
    scene.tracker.onChildLine(
      JSON.stringify({
        type: "control_request",
        ...wireOf([["request_id", "req-bare"]]),
        request: {
          subtype: "can_use_tool",
          ...wireOf([["tool_name", "AskUserQuestion"]]),
          input: { questions: [] },
        },
      }),
    );
    expect(await scene.tracker.answer({ id: "c1", kind: "answerQuestion", deny: true })).toMatchObject({
      ok: true,
      requestId: "req-bare",
    });
    expect(JSON.parse(scene.toChild[0] ?? "")).toEqual({
      type: "control_response",
      response: {
        subtype: "success",
        ...wireOf([["request_id", "req-bare"]]),
        response: { behavior: "deny", message: DEFAULT_DENY_MESSAGE },
      },
    });
  });

  test("a Desktop reply after the turn ended is no longer the tracker's to drop", async () => {
    const scene = createScene();
    scene.tracker.onChildLine(
      askUserQuestionLine({ requestId: "req-a", toolUseId: "toolu_a", questions: [{ question: "Q" }] }),
    );
    expect(await scene.tracker.answer({ id: "c1", kind: "answerQuestion", deny: true })).toMatchObject({
      ok: true,
    });
    scene.tracker.onChildLine(JSON.stringify({ type: "result", subtype: "success" }));
    expect(scene.tracker.tryInterceptStdin(desktopReplyLine("req-a", "allow"))).toBe(false);
  });
});
