import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { recordField } from "../acp/acp-json.policy.ts";
import {
  type CodexEventsWorld,
  notifyFrom,
  openCodexWorld,
  resultsOf,
  userLine,
} from "./_codex-events-world.ts";
import type { FakeRpc } from "./_codex-fake-rpc.ts";
import { answeringCodex, createFakeCodex, type FakeCodex } from "./_codex-fake-server.ts";
import type { CodexAnswer } from "./codex-connection.types.ts";

/*
 * A side question and a title, as Desktop asks for them of a Codex session: each is answered by a Codex started for it
 * alone, while the session's own Codex, its turn and its conversation go on as if nothing had been asked.
 */

interface AtWork {
  readonly world: CodexEventsWorld;
  readonly own: FakeCodex;
  readonly transcript: readonly string[];
  /** The answer to Desktop's `request`, once it is given. */
  ask(id: string, request: JsonRecord): Promise<JsonRecord | undefined>;
  leave(): Promise<void>;
}

/** A session whose own Codex is in the middle of its turn, and the ones started beside it, in order. */
async function atWork(asides: readonly FakeRpc[]): Promise<AtWork> {
  const own = createFakeCodex((method): CodexAnswer => {
    if (method === "thread/start") {
      return { kind: "result", result: { thread: { id: "thread-1" } } };
    }
    return { kind: "result", result: { turn: { id: "turn-1" } } };
  });
  const transcript: string[] = [];
  const world = await openCodexWorld([own, ...asides], [], { transcript });
  world.stdin.push(userLine("u-1", "Port the parser"));
  await waitUntil(() => own.hasStarted("turn-1"), "the turn begun");
  return {
    world,
    own,
    transcript,
    ask: async (id: string, request: JsonRecord): Promise<JsonRecord | undefined> => {
      world.stdin.push(controlLine(id, request));
      await waitUntil(() => findControlReply(world.emitted, id) !== undefined, `the answer to ${id}`);
      return recordField(findControlReply(world.emitted, id), "response");
    },
    leave: async (): Promise<void> => {
      notifyFrom(own, "turn/completed", {
        threadId: "thread-1",
        turn: { id: "turn-1", status: "completed" },
      });
      await waitUntil(() => resultsOf(world).length === 1, "the turn over");
      world.stdin.end();
      await world.running;
    },
  };
}

function paramsOf(codex: FakeRpc, method: string): JsonRecord | undefined {
  return codex.calls.find((call) => call.method === method)?.params;
}

test("a side question is answered while the turn runs, from the conversation, on a thread that keeps and changes nothing", async () => {
  const aside = answeringCodex("The parser, in Rust.");
  const session = await atWork([aside]);
  const linesBefore = session.transcript.length;
  const answer = await session.ask("side-1", { subtype: "side_question", question: "What are you porting?" });
  const linesAfter = session.transcript.length;
  const shown = JSON.stringify(session.world.emitted.filter((line) => line.type !== "control_response"));
  const ownCalls = session.own.calls.filter(({ method }) => method === "turn/start").length;
  await session.leave();

  expect(answer).toMatchObject({ subtype: "success", response: { response: "The parser, in Rust." } });
  const told = JSON.stringify(paramsOf(aside, "turn/start"));
  expect(told).toContain("Port the parser");
  expect(told).toContain("Side question: What are you porting?");
  expect(paramsOf(aside, "thread/start")).toMatchObject({
    ephemeral: true,
    sandbox: "read-only",
    approvalPolicy: "never",
  });
  // Nothing of it reached the conversation, on Desktop, in the transcript or in the session's own Codex.
  expect(shown).not.toContain("in Rust");
  expect(linesAfter).toBe(linesBefore);
  expect(ownCalls).toBe(1);
});

test("a side question Codex could not answer says why, and the next one is answered", async () => {
  const failing = createFakeCodex((method): CodexAnswer => {
    if (method === "thread/start") {
      return { kind: "result", result: { thread: { id: "thread-aside" } } };
    }
    if (method === "turn/start") {
      return { kind: "refused", code: -32_600, message: "the quota is spent" };
    }
    return { kind: "result", result: {} };
  });
  const session = await atWork([failing, answeringCodex("Answered after all.")]);
  const failed = await session.ask("side-1", { subtype: "side_question", question: "What next?" });
  const later = await session.ask("side-2", { subtype: "side_question", question: "What next?" });
  await session.leave();

  expect(failed).toMatchObject({ subtype: "error", error: expect.stringContaining("the quota is spent") });
  expect(later).toMatchObject({ response: { response: "Answered after all." } });
});

test("a title is one Codex wrote, and is kept in the transcript only when asked to be", async () => {
  const session = await atWork([answeringCodex('"Port the parser to Rust."'), answeringCodex("Parser port")]);
  const titles = (): readonly string[] => session.transcript.filter((line) => line.includes("ai-title"));
  const request = { subtype: "generate_session_title", description: "Port it" };
  const first = await session.ask("title-1", { ...request, persist: false });
  const keptThen = titles().length;
  const second = await session.ask("title-2", { ...request, persist: true });
  await session.leave();

  expect(first).toMatchObject({ response: { title: "Port the parser to Rust" } });
  expect(keptThen).toBe(0);
  expect(second).toMatchObject({ response: { title: "Parser port" } });
  expect(titles().map((line) => JSON.parse(line))).toEqual([
    expect.objectContaining({ aiTitle: "Parser port" }),
  ]);
});

test("a session that ends while a side question is out ends the Codex asked", async () => {
  const slow = createFakeCodex((method): CodexAnswer => {
    if (method === "thread/start") {
      return { kind: "result", result: { thread: { id: "thread-aside" } } };
    }
    return { kind: "result", result: { turn: { id: "turn-aside" } } };
  });
  const session = await atWork([slow]);
  session.world.stdin.push(controlLine("side-1", { subtype: "side_question", question: "What next?" }));
  await waitUntil(() => slow.hasStarted("turn-aside"), "the question asked");
  await session.leave();
  await slow.connection.exited;

  expect(findControlReply(session.world.emitted, "side-1")).toBeUndefined();
});
