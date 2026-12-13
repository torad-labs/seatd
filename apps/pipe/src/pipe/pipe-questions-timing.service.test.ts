import { describe, expect, test } from "bun:test";
import { manualPipeTimer } from "./_manual-pipe-timer.ts";
import { askUserQuestionLine, createScene, desktopReplyLine, wireOf } from "./_pipe-question-scene.ts";
import { until } from "./_pipe-scene.ts";
import { createRelay } from "./pipe-relay.service.ts";
import type { Relay } from "./pipe-relay.types.ts";

/*
 * When an answer from `seatd answer` is written to the program, and what is said of one that is not: a reported
 * failure means nothing was written, or says the answer may still land; and an answer is written only to a question
 * that is still open at the moment its turn to be written comes.
 */

/** Far past any wait an answer is allowed. */
const LONG_PAST_MS = 60_000;

/** The program's input behind a real relay: what the caller says, and what was written, held back while asked. */
interface ProgramInput {
  readonly relay: Relay;
  /** Each line the program was handed, written or held back. */
  readonly attempted: string[];
  readonly written: string[];
  readonly pumping: Promise<void>;
  say(text: string): void;
  holdWritesOf(text: string): void;
  release(): void;
}

function programInput(): ProgramInput {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const attempted: string[] = [];
  const written: string[] = [];
  const held = Promise.withResolvers<void>();
  let heldText: string | undefined;
  const relay = createRelay({
    write: (bytes: Uint8Array): void | Promise<void> => {
      const text = decoder.decode(bytes);
      attempted.push(text);
      if (heldText !== undefined && text.includes(heldText)) {
        return held.promise.then(() => {
          written.push(text);
        });
      }
      written.push(text);
      return undefined;
    },
    end: (): void => undefined,
  });
  let caller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const pumping = relay.pump(
    new ReadableStream<Uint8Array>({
      start(controller: ReadableStreamDefaultController<Uint8Array>): void {
        caller = controller;
      },
    }),
  );
  return {
    relay,
    attempted,
    written,
    pumping,
    say: (text: string): void => caller?.enqueue(encoder.encode(text)),
    holdWritesOf: (text: string): void => {
      heldText = text;
    },
    release: (): void => held.resolve(),
  };
}

function hasWritten(input: ProgramInput, text: string): boolean {
  return input.written.some((line) => line.includes(text));
}

/** A seat whose caller is part way through a line, so anything put in waits for its turn. */
async function midLineScene(): Promise<{
  readonly scene: ReturnType<typeof createScene>;
  readonly input: ProgramInput;
  readonly timer: ReturnType<typeof manualPipeTimer>;
}> {
  const timer = manualPipeTimer();
  const scene = createScene(timer);
  const input = programInput();
  scene.tracker.bindInsert((line: string, isCurrent: () => boolean) => input.relay.insert(line, isCurrent));
  input.say("first\npart");
  await until(() => hasWritten(input, "part"), "the caller's unfinished line reached the program");
  scene.tracker.onChildLine(
    askUserQuestionLine({ requestId: "req-1", toolUseId: "toolu_1", questions: [{ question: "Q" }] }),
  );
  return { scene, input, timer };
}

describe("QuestionTracker answer deadline", () => {
  test("an answer that cannot be written in time is never written later, and the question stays open", async () => {
    const { scene, input, timer } = await midLineScene();
    const answering = scene.tracker.answer({ id: "c1", kind: "answerQuestion", deny: true });
    timer.advance(LONG_PAST_MS);
    expect(await answering).toMatchObject({
      ok: false,
      errorKind: "transport",
      reason: expect.stringContaining("nothing was written"),
    });

    input.say("\n");
    await until(() => hasWritten(input, "\n"), "the caller finished its line");
    expect(await scene.tracker.answer({ id: "c2", kind: "answerQuestion", deny: true })).toMatchObject({
      ok: true,
      requestId: "req-1",
    });
    expect(input.written.filter((line) => line.includes("req-1"))).toHaveLength(1);
  });

  test("an answer whose write had begun when time ran out may still land, and is said so", async () => {
    const timer = manualPipeTimer();
    const scene = createScene(timer);
    const input = programInput();
    scene.tracker.bindInsert((line: string, isCurrent: () => boolean) => input.relay.insert(line, isCurrent));
    input.holdWritesOf("control_response");
    input.say("first\n");
    await until(() => hasWritten(input, "first"), "the caller's first line reached the program");
    scene.tracker.onChildLine(
      askUserQuestionLine({ requestId: "req-1", toolUseId: "toolu_1", questions: [{ question: "Q" }] }),
    );
    const answering = scene.tracker.answer({ id: "c1", kind: "answerQuestion", deny: true });
    await until(() => input.attempted.some((line) => line.includes("req-1")), "the answer's write began");
    timer.advance(LONG_PAST_MS);
    expect(await answering).toMatchObject({
      ok: false,
      errorKind: "uncertain",
      reason: expect.stringContaining("may still land"),
    });

    input.release();
    await until(() => hasWritten(input, "req-1"), "the answer landed");
    await until(() => scene.toDesktop.length > 0, "Desktop's prompt closed");
    expect(scene.toDesktop).toEqual([
      JSON.stringify({ type: "control_cancel_request", ...wireOf([["request_id", "req-1"]]) }),
    ]);
  });
});

describe("QuestionTracker answer at the moment of writing", () => {
  test("replaying an identical prompt keeps its queued answer", async () => {
    const { scene, input } = await midLineScene();
    const answering = scene.tracker.answer({ id: "c1", kind: "answerQuestion", deny: true });
    scene.tracker.onChildLine(
      askUserQuestionLine({ requestId: "req-1", toolUseId: "toolu_1", questions: [{ question: "Q" }] }),
    );
    input.say("\n");
    expect(await answering).toMatchObject({ ok: true, requestId: "req-1" });
    expect(input.written.filter((line) => line.includes("req-1"))).toHaveLength(1);
  });

  test.each([
    [
      "the program changes the question under the same ids",
      (scene: ReturnType<typeof createScene>): void =>
        scene.tracker.onChildLine(
          askUserQuestionLine({
            requestId: "req-1",
            toolUseId: "toolu_1",
            questions: [{ question: "changed" }],
          }),
        ),
    ],
    [
      "the program withdraws it",
      (scene: ReturnType<typeof createScene>): void =>
        scene.tracker.onChildLine(
          JSON.stringify({ type: "control_cancel_request", ...wireOf([["request_id", "req-1"]]) }),
        ),
    ],
    [
      "its turn ends",
      (scene: ReturnType<typeof createScene>): void =>
        scene.tracker.onChildLine(JSON.stringify({ type: "result", subtype: "success" })),
    ],
    [
      "Desktop answers it first",
      (scene: ReturnType<typeof createScene>): void => {
        expect(scene.tracker.tryInterceptStdin(desktopReplyLine("req-1", "allow"))).toBe(false);
      },
    ],
  ])(
    "a question that is no longer asked by the time its answer would be written gets none: %s",
    async (_, ends) => {
      const { scene, input } = await midLineScene();
      const answering = scene.tracker.answer({ id: "c1", kind: "answerQuestion", deny: true });
      ends(scene);
      input.say("\n");
      expect(await answering).toMatchObject({ ok: false, errorKind: "not-pending" });
      expect(hasWritten(input, "req-1")).toBe(false);
      expect(scene.toDesktop).toEqual([]);
    },
  );
});

describe("QuestionTracker selection", () => {
  test("the id the list of open prompts gives selects that prompt, even one that named no tool use", async () => {
    const scene = createScene();
    scene.tracker.onChildLine(
      askUserQuestionLine({ requestId: "req-1", toolUseId: "toolu_1", questions: [{ question: "Q1" }] }),
    );
    scene.tracker.onChildLine(
      JSON.stringify({
        type: "control_request",
        ...wireOf([["request_id", "req-2"]]),
        request: {
          subtype: "can_use_tool",
          ...wireOf([["tool_name", "AskUserQuestion"]]),
          input: { questions: [{ question: "Q2" }] },
        },
      }),
    );
    const ambiguous = await scene.tracker.answer({ id: "c-amb", kind: "answerQuestion", deny: true });
    expect(ambiguous).toMatchObject({ ok: false, reason: expect.stringContaining("toolu_1, req-2") });

    expect(
      await scene.tracker.answer({ id: "c-2", kind: "answerQuestion", toolUseId: "req-2", deny: true }),
    ).toMatchObject({ ok: true, requestId: "req-2" });
  });
});
