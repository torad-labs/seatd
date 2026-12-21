import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import { countOf, promptCalls } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord, JsonValue } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Behavior tests for `ask_question` / `elicitation/create` over `runAcpSession`:
 * - advertises `clientCapabilities.elicitation.form` in `initialize`;
 * - prompts Desktop via `AskUserQuestion` `can_use_tool` even in `bypassPermissions` mode;
 * - cancels an open `AskUserQuestion` card and steers immediately when the user replies in chat instead.
 */

const END: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const ELICITATION_RPC_ID = 77;

const ASK_SCHEMA = wireObject([
  ["type", "object"],
  [
    "properties",
    wireObject([
      [
        "q1",
        {
          type: "string",
          title: "How should new surfaces be built?",
          oneOf: [
            { const: "1", title: "(Recommended) Comp-first" },
            { const: "2", title: "Code-first" },
          ],
        },
      ],
      ["q1_other", { type: "string", title: "Other" }],
    ]),
  ],
]);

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

function emitAskQuestionAndElicitation(self: FakeAgy, toolCallId: string): void {
  self.emit(
    updateEnvelope({
      sessionUpdate: "tool_call",
      toolCallId,
      name: "ask_question",
      title: "ask_question",
      kind: "other",
      rawInput: {
        questions: [
          wireObject([
            ["question", "How should new surfaces be built?"],
            ["options", ["(Recommended) Comp-first", "Code-first"]],
            ["is_multi_select", false],
          ]),
        ],
      },
    }),
  );
  self.emit({
    jsonrpc: "2.0",
    id: ELICITATION_RPC_ID,
    method: "elicitation/create",
    params: {
      sessionId: "agy-sess-1",
      toolCallId,
      mode: "form",
      message: "Please answer",
      requestedSchema: ASK_SCHEMA,
    },
  });
}

interface ElicitationFakeAgy extends FakeAgy {
  readonly responses: { readonly id: JsonValue; readonly result: JsonRecord }[];
}

function createElicitationAgy(options: {
  readonly firstPrompt: PromiseWithResolvers<AcpAnswer>;
  readonly secondPrompt?: PromiseWithResolvers<AcpAnswer>;
  onInitialize?(caps: JsonRecord | undefined): void;
}): ElicitationFakeAgy {
  const responses: { readonly id: JsonValue; readonly result: JsonRecord }[] = [];
  let prompts = 0;
  const base = createFakeAgy((method, params, self) => {
    if (method === "initialize") {
      options.onInitialize?.(recordField(params, "clientCapabilities"));
      return { kind: "result", result: { agentCapabilities: {} } };
    }
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      prompts += 1;
      if (prompts === 1) {
        emitAskQuestionAndElicitation(self, "call_ask_1");
        return options.firstPrompt.promise;
      }
      options.firstPrompt.resolve(END);
      return options.secondPrompt?.promise ?? END;
    }
    return { kind: "result", result: {} };
  });
  return {
    ...base,
    responses,
    connection: {
      ...base.connection,
      respond: (id: JsonValue, result: JsonRecord): boolean => {
        responses.push({ id, result });
        return true;
      },
    },
  };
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
          ["updatedInput", { answers: { "How should new surfaces be built?": "Comp-first (Recommended)" } }],
          ...Object.entries(naming),
        ]),
      ],
    ]),
  };
}

test.each([
  ["returns answers to agy", {}, { action: "accept", content: { q1: "1" } }],
  // An answer that names another card answers a different question, so this one's is not taken from it.
  [
    "declines an answer naming another card",
    wireObject([["toolUseID", "not-that-id"]]),
    { action: "decline" },
  ],
] as const)(
  "elicitation/create prompts Desktop with AskUserQuestion even in bypassPermissions mode and %s",
  async (_name, naming, expected) => {
    const firstPrompt = Promise.withResolvers<AcpAnswer>();
    let initCapabilities: JsonRecord | undefined;
    const agy = createElicitationAgy({
      firstPrompt,
      onInitialize: (caps: JsonRecord | undefined): void => {
        initCapabilities = caps;
      },
    });
    const harness = createSessionHarness({
      argv: ["--model=claude-antigravity--gem-4-neon", "--permission-mode=bypassPermissions"],
      agy,
    });
    const stdin = createLineStream();
    const running = runAcpSession(harness.deps, stdin.iterable);
    stdin.push(controlLine("init-1", { subtype: "initialize" }));
    await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
    stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Design the hero" } });

    await waitUntil(() => findAskUserQuestionRequest(harness.emitted) !== undefined);
    const requestId = stringField(findAskUserQuestionRequest(harness.emitted), "request_id") ?? "";
    stdin.push(allowAskResponse(requestId, naming));

    await waitUntil(() => agy.responses.some((reply) => reply.id === ELICITATION_RPC_ID));
    agy.emit(
      updateEnvelope({ sessionUpdate: "tool_call_update", toolCallId: "call_ask_1", status: "completed" }),
    );
    firstPrompt.resolve(END);
    await waitUntil(() => harness.emitted.some((line) => line.type === "result"));
    stdin.end();
    await running;

    expect(initCapabilities).toEqual({ elicitation: { form: {} } });
    expect(agy.responses.find((reply) => reply.id === ELICITATION_RPC_ID)?.result).toEqual(expected);
    expect(JSON.stringify(harness.emitted).includes("Your questions have been answered:")).toBe(
      expected.action === "accept",
    );
  },
);

test("typing a chat reply while AskUserQuestion is open cancels elicitation and steers straight into agy without queueing", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const secondPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createElicitationAgy({ firstPrompt, secondPrompt });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const stdin = createLineStream();
  const running = runAcpSession({ ...harness.deps, canSteerTurns: true }, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Ask me" } });
  await waitUntil(() => findAskUserQuestionRequest(harness.emitted) !== undefined);

  stdin.push({
    type: "user",
    uuid: "u-chat-override",
    priority: "next",
    message: { role: "user", content: "Actually keep what we have on torad.ai" },
  });
  await waitUntil(() => promptCalls(agy).length === 2);
  secondPrompt.resolve(END);
  await waitUntil(() => countOf(harness.emitted, (line) => line.type === "result") === 1);
  stdin.end();
  await running;

  expect(agy.responses.find((reply) => reply.id === ELICITATION_RPC_ID)?.result).toEqual({
    action: "cancel",
  });
  expect(harness.emitted.some((line) => line.type === "control_cancel_request")).toBe(true);
  expect(JSON.stringify(promptCalls(agy)[1]?.prompt)).toContain("Actually keep what we have on torad.ai");
});

test("a bare allow without updatedInput.answers declines instead of accepting empty answers", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createElicitationAgy({ firstPrompt });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Ask me" } });
  await waitUntil(() => findAskUserQuestionRequest(harness.emitted) !== undefined);
  const requestId = stringField(findAskUserQuestionRequest(harness.emitted), "request_id") ?? "";
  stdin.push({
    type: "control_response",
    response: wireObject([
      ["subtype", "success"],
      ["request_id", requestId],
      ["response", { behavior: "allow" }],
    ]),
  });
  await waitUntil(() => agy.responses.some((reply) => reply.id === ELICITATION_RPC_ID));
  firstPrompt.resolve(END);
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"));
  stdin.end();
  await running;

  expect(agy.responses.find((reply) => reply.id === ELICITATION_RPC_ID)?.result).toEqual({
    action: "decline",
  });
});

test("a priority: later message does not cancel an open AskUserQuestion card", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createElicitationAgy({ firstPrompt });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const stdin = createLineStream();
  const running = runAcpSession({ ...harness.deps, canSteerTurns: true }, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Ask me" } });
  await waitUntil(() => findAskUserQuestionRequest(harness.emitted) !== undefined);
  stdin.push({
    type: "user",
    uuid: "u-later",
    priority: "later",
    message: { role: "user", content: "Do this after the turn" },
  });
  await Bun.sleep(10);
  expect(agy.responses).toHaveLength(0);
  const requestId = stringField(findAskUserQuestionRequest(harness.emitted), "request_id") ?? "";
  stdin.push(allowAskResponse(requestId));
  await waitUntil(() => agy.responses.some((reply) => reply.id === ELICITATION_RPC_ID));
  firstPrompt.resolve(END);
  await waitUntil(() => countOf(harness.emitted, (line) => line.type === "result") === 2);
  stdin.end();
  await running;
  expect(agy.responses[0]?.result).toEqual({ action: "accept", content: { q1: "1" } });
});
