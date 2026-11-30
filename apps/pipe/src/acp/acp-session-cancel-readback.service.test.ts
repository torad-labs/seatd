import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, WakeupTranscriptStep } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { readOwnMcpServers } from "./acp-own-mcp.adapter.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Resilience tests for hung-cancel timeout detachment, own-MCP invalid JSON parsing, and failed catalog readback
 * in `seatd-pipe --acp`.
 */

const SHORT_CANCEL_TIMEOUT_MS = 30;

function createHungAndRevivedAgents(
  hungPrompt: PromiseWithResolvers<AcpAnswer>,
  onFirstPrompt: () => void,
): {
  readonly firstAgy: ReturnType<typeof createFakeAgy>;
  readonly secondAgy: ReturnType<typeof createFakeAgy>;
} {
  const firstAgy = createFakeAgy((method, _params, self) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      onFirstPrompt();
      self.emit(
        updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } }),
      );
      return hungPrompt.promise;
    }
    return { kind: "result", result: {} };
  });
  const secondAgy = createFakeAgy((method) => {
    if (method === "session/resume" || method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
  return { firstAgy, secondAgy };
}

test("detaches hung agy when cancelling held prompt times out and auto-revives for next turn", async () => {
  const hungPrompt = Promise.withResolvers<AcpAnswer>();
  let firstPrompts = 0;
  const { firstAgy, secondAgy } = createHungAndRevivedAgents(hungPrompt, (): void => {
    firstPrompts += 1;
  });
  let spawns = 0;
  let emitStep: ((step: WakeupTranscriptStep) => void) | undefined;
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy: firstAgy,
    wakeupWatch: {
      watch: (options: { readonly agySessionId: string; onStep(step: WakeupTranscriptStep): void }) => {
        emitStep = options.onStep;
        return {
          pause: (): void => undefined,
          resumeFromEnd: (): Promise<void> => Promise.resolve(),
          stop: (): void => undefined,
        };
      },
    },
  });
  const deps = {
    ...harness.deps,
    canSteerTurns: true,
    replySettleMs: 1,
    cancelTimeoutMs: SHORT_CANCEL_TIMEOUT_MS,
    startAgy: () => {
      spawns += 1;
      let target = secondAgy;
      if (spawns === 1) {
        target = firstAgy;
      }
      return Promise.resolve({ connection: target.connection, reason: "" });
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Turn 1" } });
  await waitUntil(() => firstPrompts === 1 && emitStep !== undefined);
  emitStep?.({ kind: "user_input" });
  emitStep?.({ kind: "planner", thinking: "", content: "Done.", toolCalls: [], usage: undefined });
  await waitUntil(() => harness.emitted.filter((line) => line.type === "result").length === 1);
  stdin.push({ type: "user", uuid: "u-now", priority: "now", message: { role: "user", content: "Urgent" } });
  await waitUntil(() => harness.emitted.filter((line) => line.type === "result").length === 2);
  stdin.end();
  await running;

  expect(spawns).toBe(2);
  expect(secondAgy.calls.filter((call) => call.method === "session/prompt")).toHaveLength(1);
});

test("readOwnMcpServers returns undefined without logging contents and readMcpStatus never reports connected on catalog error", async () => {
  const logged: string[] = [];
  const secretToken = "sk-top-secret-token";
  const parsed = await readOwnMcpServers(
    { readMcpConfig: () => Promise.resolve(`{ "broken": "${secretToken}`) },
    undefined,
    {
      log: (line: string): void => {
        logged.push(line);
      },
    },
  );
  expect(parsed).toBeUndefined();
  expect(logged).toHaveLength(1);
  expect(logged[0]).not.toContain(secretToken);

  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(
    { ...harness.deps, readAgyCatalog: () => Promise.reject(new Error("catalog unreadable")) },
    stdin.iterable,
  );
  stdin.push(
    controlLine("init-1", {
      subtype: "initialize",
      mcpServers: wireObject([["ext", { type: "http", url: "https://example.test/mcp" }]]),
    }),
  );
  stdin.push(controlLine("status-1", { subtype: "mcp_status" }));
  stdin.end();
  await running;

  const body = recordField(
    recordField(findControlReply(harness.emitted, "status-1"), "response"),
    "response",
  );
  const rows = arrayField(body, "mcpServers").filter(isJsonRecord);
  const extRow = rows.find((row) => stringField(row, "name") === "ext");
  expect(extRow?.status).not.toBe("connected");
});
