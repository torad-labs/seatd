import type { FakeRpc } from "./_codex-fake-rpc.ts";
import { createFakeCodex } from "./_codex-fake-server.ts";
import type { CodexAnswer } from "./codex-connection.types.ts";

/* The Codex app-server of the protocol conformance suite: two models, and a first turn that runs one command. */

const SAMPLE_INPUT_TOKENS = 400;
const SAMPLE_OUTPUT_TOKENS = 50;
const COMMAND = { id: "task-live-1", type: "commandExecution", command: "sleep 30", processId: "4242" };

const EFFORTS = [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }];
const MODELS = [
  { id: "gpt-6.2-sol", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", isDefault: true },
  { id: "gpt-6.2-astra", model: "gpt-6.2-astra", displayName: "GPT-6.2-Astra", isDefault: false },
].map((model) => ({ ...model, supportedReasoningEfforts: EFFORTS }));

function createConformanceCodex(turnGate?: Promise<void>): FakeRpc {
  let turnCount = 0;
  const codex = createFakeCodex(async (method, _params, self): Promise<CodexAnswer> => {
    if (method === "initialize") {
      return { kind: "result", result: { userAgent: "codex/0.170.0" } };
    }
    if (method === "model/list") {
      return { kind: "result", result: { data: MODELS } };
    }
    if (method === "thread/start" || method === "thread/resume") {
      return { kind: "result", result: { thread: { id: "thread-conformance-1" } } };
    }
    if (method === "turn/start") {
      turnCount += 1;
      if (turnCount === 1 && turnGate !== undefined) {
        self.emit({
          jsonrpc: "2.0",
          method: "item/started",
          params: { item: COMMAND },
        });
        await turnGate;
      }
      self.emit({
        jsonrpc: "2.0",
        method: "thread/tokenUsage/updated",
        params: {
          tokenUsage: {
            last: {
              inputTokens: SAMPLE_INPUT_TOKENS,
              cachedInputTokens: 0,
              cacheWriteInputTokens: 0,
              outputTokens: SAMPLE_OUTPUT_TOKENS,
            },
          },
        },
      });
      self.emit({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { turn: { id: `t-${turnCount}`, status: "completed" } },
      });
      return { kind: "result", result: { turn: { id: `t-${turnCount}` } } };
    }
    if (method === "thread/backgroundTerminals/terminate") {
      self.emit({
        jsonrpc: "2.0",
        method: "item/completed",
        params: { item: { ...COMMAND, status: "failed", exitCode: -1 } },
      });
      return { kind: "result", result: { terminated: true } };
    }
    return { kind: "result", result: {} };
  });
  Object.assign(codex.connection, {
    endTerminal: async (terminate: () => Promise<boolean>): Promise<"ended"> => {
      await terminate();
      return "ended";
    },
  });
  return codex;
}

export { createConformanceCodex };
