import { expect, test } from "bun:test";
import { runAgyDesktop } from "../stream-v2/pipe-agy-desktop.service.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import {
  asideAgy,
  askOf,
  createFakeAgy,
  type FakeAgy,
  ROSTER_RESULT,
  updateOf,
} from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { recordField } from "./acp-json.policy.ts";

/*
 * A side question and a title, as Desktop asks for them of an `agy` session: each is answered by an `agy` started for
 * it alone, while the session's own `agy`, its turn and its transcript go on as if nothing had been asked.
 */

const ANSWERED: AgentAnswer = { kind: "result", result: { stopReason: "end_turn" } };

/** A session whose own `agy` holds its one turn open until it is ended, and each `agy` started beside it. */
async function atWork(asides: readonly FakeAgy[]): Promise<{
  readonly agy: FakeAgy;
  readonly transcriptLines: readonly string[];
  /** Desktop's request, not waited for. */
  ask(id: string, request: JsonRecord): void;
  answerOf(id: string): JsonRecord | undefined;
  answered(id: string): Promise<JsonRecord | undefined>;
  leave(): Promise<void>;
}> {
  const turn = Promise.withResolvers<AgentAnswer>();
  const agy = createFakeAgy((method) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    return turn.promise;
  });
  const left = [...asides];
  const transcript: { current: string | undefined } = { current: undefined };
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    existingTranscriptRef: transcript,
    aside: (): FakeAgy => {
      const next = left.shift();
      if (next === undefined) {
        throw new Error("one agy too many was started");
      }
      return next;
    },
  });
  const stdin = createLineStream();
  const running = runAgyDesktop(harness.deps, stdin.iterable);
  stdin.push(controlLine("init", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Port the parser" } });
  await waitUntil(() => agy.calls.some(({ method }) => method === "prompt"), "the turn begun");
  transcript.current = harness.transcriptLines.join("\n");
  const answerOf = (id: string): JsonRecord | undefined =>
    recordField(findControlReply(harness.emitted, id), "response");
  return {
    agy,
    transcriptLines: harness.transcriptLines,
    ask: (id: string, request: JsonRecord): void => stdin.push(controlLine(id, request)),
    answerOf,
    answered: async (id: string): Promise<JsonRecord | undefined> => {
      await waitUntil(() => answerOf(id) !== undefined, `the answer to ${id}`);
      return answerOf(id);
    },
    leave: async (): Promise<void> => {
      stdin.end();
      turn.resolve(ANSWERED);
      await running;
    },
  };
}

function promptOf(agy: FakeAgy): string {
  return JSON.stringify(agy.calls.find(({ method }) => method === "prompt")?.params ?? {});
}

test("a side question is answered while the turn runs, from what the session holds, and leaves the session as it was; asked again, it is answered again", async () => {
  const first = createFakeAgy((method, _params, fake): AgentAnswer => {
    if (method === "open") {
      return { kind: "result", result: { sessionId: "agy-aside-1", model: "gemini-4-neon" } };
    }
    const said = (text: string): void =>
      fake.emit(updateOf({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }));
    said("Let me look.");
    fake.emit(updateOf({ sessionUpdate: "tool_call", toolCallId: "call-1", name: "run_command" }));
    fake.emit(askOf({ toolCallId: "call-1", name: "run_command" }));
    said("The parser ");
    said("in Rust.");
    return ANSWERED;
  });
  const second = asideAgy("Still the parser.");
  const session = await atWork([first, second]);
  const linesBefore = session.transcriptLines.length;
  const question = { subtype: "side_question", question: "What are you porting?" };
  session.ask("side-1", question);
  const answer = await session.answered("side-1");
  const history = [{ question: "What are you porting?", response: "The parser in Rust." }];
  session.ask("side-2", { ...question, question: "And now?", history });
  const again = await session.answered("side-2");
  const linesAfter = session.transcriptLines.length;
  await session.leave();

  expect(answer).toMatchObject({ subtype: "success", response: { response: "The parser in Rust." } });
  expect(again).toMatchObject({ response: { response: "Still the parser." } });
  expect(promptOf(first)).toContain("Port the parser");
  expect(promptOf(first)).toContain("Side question: What are you porting?");
  expect(promptOf(second)).toContain("The parser in Rust.");
  // What it asked leave for was refused, and nothing reached the session's own agy or its transcript.
  expect(first.replies).toEqual([expect.objectContaining({ id: "call-1", decision: "refuse" })]);
  expect(session.agy.calls.map(({ method }) => method)).toEqual(["open", "prompt"]);
  expect(linesAfter).toBe(linesBefore);
});

test("a side question agy could not answer says why, and Desktop's own recap starts no agy", async () => {
  const session = await atWork([
    createFakeAgy(() => ({ kind: "refused", message: "the quota is spent" })),
    asideAgy("Answered after all."),
  ]);
  session.ask("side-1", { subtype: "side_question", question: "What next?" });
  const failed = await session.answered("side-1");
  session.ask("recap-1", { subtype: "side_question", question: "Recap the session", by: "app" });
  const recap = await session.answered("recap-1");
  session.ask("odd-1", { subtype: "side_question", question: "What next?", history: ["before"] });
  const odd = await session.answered("odd-1");
  session.ask("side-2", { subtype: "side_question", question: "What next?" });
  const later = await session.answered("side-2");
  await session.leave();

  expect(failed).toMatchObject({ subtype: "error", error: expect.stringContaining("the quota is spent") });
  expect(recap).toMatchObject({ subtype: "error", error: expect.stringContaining("not offered on agy") });
  expect(odd).toMatchObject({ subtype: "error", error: expect.stringContaining("history an array") });
  expect(later).toMatchObject({ response: { response: "Answered after all." } });
});

test("a session that ends while a side question is out closes the agy asked, and answers nothing late", async () => {
  const held = Promise.withResolvers<AgentAnswer>();
  const slow = createFakeAgy((method) => {
    if (method === "open") {
      return { kind: "result", result: { sessionId: "agy-aside-1" } };
    }
    return held.promise;
  });
  let closes = 0;
  const { close } = slow.connection;
  const closing = {
    ...slow,
    connection: {
      ...slow.connection,
      close: (): void => {
        closes += 1;
        close();
        held.resolve({ kind: "ended" });
      },
    },
  };
  const session = await atWork([closing]);
  session.ask("side-1", { subtype: "side_question", question: "What next?" });
  await waitUntil(() => slow.calls.some(({ method }) => method === "prompt"), "the question asked");
  await session.leave();

  expect(closes).toBeGreaterThan(0);
  expect(session.answerOf("side-1")?.subtype).not.toBe("success");
});

test("a title is one agy wrote, kept in the transcript only when asked to be, and never as the person's own", async () => {
  const session = await atWork([asideAgy('\n"Port the parser to Rust."\n'), asideAgy("Parser port")]);
  const titles = (): readonly string[] => session.transcriptLines.filter((line) => line.includes("-title"));
  session.ask("title-1", { subtype: "generate_session_title", description: "Port it", persist: false });
  const first = await session.answered("title-1");
  const keptThen = titles().length;
  session.ask("title-2", { subtype: "generate_session_title", description: "Port it", persist: true });
  const second = await session.answered("title-2");
  session.ask("title-3", { subtype: "generate_session_title" });
  const none = await session.answered("title-3");
  await session.leave();

  expect(first).toMatchObject({ response: { title: "Port the parser to Rust" } });
  expect(keptThen).toBe(0);
  expect(second).toMatchObject({ response: { title: "Parser port" } });
  expect(titles().map((line) => JSON.parse(line))).toEqual([
    expect.objectContaining({ type: "ai-title", aiTitle: "Parser port" }),
  ]);
  expect(none).toMatchObject({ error: "generate_session_title: description must be a string" });
});
