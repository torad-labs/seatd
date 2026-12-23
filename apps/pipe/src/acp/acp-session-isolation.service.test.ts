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
import { commandHook, settingsOf } from "./_acp-hooks-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, DiscoveredSkills } from "./acp.types.ts";
import type { HookRunInput, HookRunOutcome } from "./acp-hook-edge.types.ts";
import { hookTableOf } from "./acp-hook-settings.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Isolation and lifecycle resilience tests for `seatd-pipe --acp`: queued action error isolation, `readAgyUsage`
 * fallback, EOF draining of hook-admitted turns, step-isolated teardown in `closeAcpSession`, single-flight open
 * with concurrent config re-sync and transient skill/memory discovery retries.
 */

const HOOK_DELAY_MS = 10;

test("after a spawn error the queued prompt still completes and returns to idle despite an unavailable usage store", async () => {
  const agy = createFakeAgy((method, _params, self) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      self.emit(
        updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }),
      );
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
  let openCount = 0;
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const deps = {
    ...harness.deps,
    readAgyUsage: () => Promise.reject(new Error("sqlite busy")),
    startAgy: () => {
      openCount += 1;
      if (openCount === 1) {
        return Promise.reject(new Error("transient spawn crash"));
      }
      return Promise.resolve({ connection: agy.connection, reason: "" });
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(controlLine("init-boom", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-after", message: { role: "user", content: "Still works" } });
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "init-boom")).toMatchObject({
    response: { subtype: "error", error: expect.stringContaining("transient spawn crash") },
  });
  const results = harness.emitted.filter((line) => line.type === "result");
  expect(results).toHaveLength(1);
  expect(results[0]?.is_error).toBe(false);
  expect(harness.records.at(-1)?.isBusy).toBe(false);
});

function respondingAgent(): ReturnType<typeof createFakeAgy> {
  return createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
}

test("EOF drains a hook-held turn and still closes agy and runs SessionEnd when removing the record fails", async () => {
  let isAgyClosed = false;
  let isSessionEndCalled = false;
  const agy = respondingAgent();
  const hookDone = Promise.withResolvers<HookRunOutcome>();
  const wrappedAgy = {
    ...agy,
    connection: {
      ...agy.connection,
      close: (): void => {
        isAgyClosed = true;
        agy.connection.close();
      },
    },
  };
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy: wrappedAgy });
  const baseOpenRecord = harness.deps.openSessionRecord;
  const deps = {
    ...harness.deps,
    openSessionRecord: (sessionId: string) => ({
      ...baseOpenRecord(sessionId),
      remove: () => Promise.reject(new Error("unlink failed")),
    }),
    hooks: {
      table: hookTableOf(
        settingsOf([
          ["UserPromptSubmit", [commandHook("slow-admit")]],
          ["SessionEnd", [commandHook("end-hook")]],
        ]),
      ),
      runner: {
        openEnvFile: () => Promise.resolve(undefined),
        run: (request: HookRunInput): Promise<HookRunOutcome> => {
          if (request.command === "slow-admit") {
            return hookDone.promise;
          }
          isSessionEndCalled = true;
          return Promise.resolve({ exitCode: 0, stdout: "", stderr: "", isTimedOut: false });
        },
      },
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-eof", message: { role: "user", content: "Do not drop me" } });
  stdin.end();
  await Bun.sleep(HOOK_DELAY_MS);
  hookDone.resolve({ exitCode: 0, stdout: "", stderr: "", isTimedOut: false });
  await running;

  const prompts = agy.calls.filter((call) => call.method === "session/prompt");
  expect(prompts).toHaveLength(1);
  expect(JSON.stringify(prompts[0])).toContain("Do not drop me");
  const results = harness.emitted.filter((line) => line.type === "result");
  expect(results.map((line) => [line.user_message_uuid, line.is_error])).toEqual([["u-eof", false]]);
  expect(isAgyClosed).toBe(true);
  expect(isSessionEndCalled).toBe(true);
});

test("retries transient discoverSkills/readClaudeMemory failure on next open and resyncs concurrent permission mode", async () => {
  const openGate = Promise.withResolvers<AcpAnswer>();
  let openAttempts = 0;
  let skillAttempts = 0;
  let memoryAttempts = 0;
  const agy = createFakeAgy((method) => {
    if (method === "initialize") {
      openAttempts += 1;
      if (openAttempts === 1) {
        return { kind: "refused", code: -32_603, message: "lock busy" };
      }
      return openGate.promise;
    }
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const deps = {
    ...harness.deps,
    discoverSkills: (): Promise<DiscoveredSkills> => {
      skillAttempts += 1;
      if (skillAttempts === 1) {
        return Promise.reject(new Error("mount hiccup"));
      }
      return Promise.resolve({
        commands: [{ name: "recovered", description: "Recovered", hint: "", body: "Recovered." }],
        skillNames: ["recovered"],
      });
    },
    readClaudeMemory: () => {
      memoryAttempts += 1;
      if (memoryAttempts === 1) {
        return Promise.reject(new Error("memory hiccup"));
      }
      return Promise.resolve([
        { path: "/home/u/.claude/CLAUDE.md", type: "User" as const, text: "Retry worked." },
      ]);
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  stdin.push(controlLine("init-2", { subtype: "initialize" }));
  await waitUntil(() => openAttempts === 2);
  stdin.push(controlLine("mode-during-open", { subtype: "set_permission_mode", mode: "plan" }));
  await waitUntil(() => findControlReply(harness.emitted, "mode-during-open") !== undefined);
  openGate.resolve({ kind: "result", result: {} });
  await waitUntil(() => findControlReply(harness.emitted, "init-2") !== undefined);
  stdin.end();
  await running;

  expect(skillAttempts).toBe(2);
  expect(memoryAttempts).toBe(2);
  expect(agy.calls).toContainEqual({
    method: "session/set_mode",
    params: { sessionId: "agy-sess-1", modeId: "plan" },
  });
  expect(JSON.stringify(findControlReply(harness.emitted, "init-2"))).toContain("recovered");
});
