import { expect, test } from "bun:test";
import { letSessionRun } from "./_acp-config-scene.ts";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  type LineStream,
} from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, questionOf, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { countOf, promptCalls } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * The questions `agy` asks the person, over a whole session:
 * - they reach Desktop as an `AskUserQuestion` `can_use_tool` even in `bypassPermissions` mode, and `agy` reads the
 *   person's answers as the call's result;
 * - an open card is closed, and the message goes in at once, when the person replies in chat instead.
 */

const END: AgentAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const CALL = "call_ask_1";
const QUESTION = "How should new surfaces be built?";
const DECLINED = "The user declined to answer these questions.";

function findAskUserQuestionRequest(emitted: readonly JsonRecord[]): JsonRecord | undefined {
  return emitted.find((line) => {
    if (stringField(line, "type") !== "control_request") {
      return false;
    }
    const req = recordField(line, "request");
    return (
      stringField(req, "subtype") === "can_use_tool" && stringField(req, "tool_name") === "AskUserQuestion"
    );
  });
}

/** An `agy` that asks the person a question in its first turn, which ends as `turn` says or once it is given more. */
function askingAgy(turn: PromiseWithResolvers<AgentAnswer>): FakeAgy {
  let prompts = 0;
  return createFakeAgy((method, _params, self) => {
    if (method !== "prompt") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    prompts += 1;
    if (prompts > 1) {
      turn.resolve(END);
      return END;
    }
    self.emit(
      questionOf(CALL, [
        wireObject([
          ["question", QUESTION],
          ["options", ["(Recommended) Comp-first", "Code-first"]],
          ["is_multi_select", false],
        ]),
      ]),
    );
    return turn.promise;
  });
}

function allowAskResponse(requestId: string, naming: JsonRecord = {}): JsonRecord {
  return {
    type: "control_response",
    response: wireObject([
      ["subtype", "success"],
      ["request_id", requestId],
      [
        "response",
        wireObject([
          ["behavior", "allow"],
          ["updatedInput", { answers: { [QUESTION]: "Comp-first (Recommended)" } }],
          ...Object.entries(naming),
        ]),
      ],
    ]),
  };
}

/** A session at the question `agy` asks in its first turn: the request Desktop was sent, and the pieces to answer it. */
async function askedSession(args: readonly string[] = []): Promise<{
  readonly agy: FakeAgy;
  readonly turn: PromiseWithResolvers<AgentAnswer>;
  readonly emitted: readonly JsonRecord[];
  readonly stdin: LineStream;
  readonly running: Promise<void>;
  readonly requestId: string;
}> {
  const turn = Promise.withResolvers<AgentAnswer>();
  const agy = askingAgy(turn);
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon", ...args], agy });
  const { emitted } = harness;
  const stdin = createLineStream();
  const running = runAcpSession({ ...harness.deps, canSteerTurns: true }, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(emitted, "init-1") !== undefined);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Design the hero" } });
  await waitUntil(() => findAskUserQuestionRequest(emitted) !== undefined, "Desktop asked");
  const requestId = stringField(findAskUserQuestionRequest(emitted), "request_id") ?? "";
  return { agy, turn, emitted, stdin, running, requestId };
}

test.each([
  [
    "gives agy the answers",
    {},
    `Your questions have been answered: "${QUESTION}"="Comp-first (Recommended)"`,
  ],
  // An answer that names another card answers a different question, so this one's is not taken from it.
  ["declines an answer naming another card", wireObject([["toolUseID", "not-that-id"]]), DECLINED],
] as const)(
  "a question of agy's prompts Desktop with AskUserQuestion even in bypassPermissions mode and %s",
  async (_name, naming, expected) => {
    const session = await askedSession(["--permission-mode=bypassPermissions"]);
    const { agy, emitted, stdin } = session;
    stdin.push(allowAskResponse(session.requestId, naming));
    await waitUntil(() => agy.replies.length > 0, "agy's answer");
    // The call is over with the person's words as its result.
    const [said] = agy.replies;
    if (said?.decision !== "reply") {
      throw new Error("agy's question was not answered");
    }
    agy.emit(
      updateOf({
        sessionUpdate: "tool_call_update",
        toolCallId: CALL,
        status: "completed",
        rawOutput: said.text,
      }),
    );
    session.turn.resolve(END);
    await waitUntil(() => emitted.some((line) => line.type === "result"));
    stdin.end();
    await session.running;

    expect(said).toEqual({ id: CALL, decision: "reply", text: expect.stringContaining(expected) });
    expect(JSON.stringify(emitted)).toContain(JSON.stringify(said.text).slice(1, -1));
  },
);

test("typing a chat reply while AskUserQuestion is open closes the question and goes straight into agy without queueing", async () => {
  const { agy, emitted, stdin, running } = await askedSession();
  stdin.push({
    type: "user",
    uuid: "u-chat-override",
    priority: "next",
    message: { role: "user", content: "Actually keep what we have on torad.ai" },
  });
  await waitUntil(() => promptCalls(agy).length === 2);
  await waitUntil(() => countOf(emitted, (line) => line.type === "result") === 1);
  stdin.end();
  await running;

  expect(agy.replies).toEqual([{ id: CALL, decision: "reply", text: "Answered in chat." }]);
  expect(emitted.some((line) => line.type === "control_cancel_request")).toBe(true);
  expect(JSON.stringify(promptCalls(agy)[1]?.prompt)).toContain("Actually keep what we have on torad.ai");
});

test("a bare allow without updatedInput.answers declines instead of giving agy empty answers", async () => {
  const { agy, turn, emitted, stdin, running, requestId } = await askedSession();
  stdin.push({
    type: "control_response",
    response: wireObject([
      ["subtype", "success"],
      ["request_id", requestId],
      ["response", { behavior: "allow" }],
    ]),
  });
  await waitUntil(() => agy.replies.length > 0, "agy's answer");
  turn.resolve(END);
  await waitUntil(() => emitted.some((line) => line.type === "result"));
  stdin.end();
  await running;

  expect(agy.replies).toEqual([{ id: CALL, decision: "reply", text: DECLINED }]);
});

test("a priority: later message does not close an open AskUserQuestion card", async () => {
  const { agy, turn, emitted, stdin, running, requestId } = await askedSession();
  stdin.push({
    type: "user",
    uuid: "u-later",
    priority: "later",
    message: { role: "user", content: "Do this after the turn" },
  });
  await letSessionRun();
  expect(agy.replies).toEqual([]);
  stdin.push(allowAskResponse(requestId));
  await waitUntil(() => agy.replies.length > 0, "agy's answer");
  turn.resolve(END);
  await waitUntil(() => countOf(emitted, (line) => line.type === "result") === 2);
  stdin.end();
  await running;
  expect(agy.replies).toEqual([
    { id: CALL, decision: "reply", text: expect.stringContaining("Your questions have been answered:") },
  ]);
});
