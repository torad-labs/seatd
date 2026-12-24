import { expect, test } from "bun:test";
import { scriptedAgy, startingInTurn, userLine } from "./_acp-config-scene.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { createFakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { commandHook, settingsOf } from "./_acp-hooks-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { DiscoveredSkills } from "./acp.types.ts";
import type { HookRunInput, HookRunOutcome } from "./acp-hook-edge.types.ts";
import { hookTableOf } from "./acp-hook-settings.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Isolation and lifecycle resilience tests for `seatd-pipe --agy`: queued action error isolation, `readAgyUsage`
 * fallback, EOF draining of hook-admitted turns, step-isolated teardown in `closeAcpSession`, and transient
 * skill/memory discovery retries with a mode chosen while `agy` opens.
 */

const HOOK_DELAY_MS = 10;

test("after a spawn error the queued prompt still completes and returns to idle despite an unavailable usage store", async () => {
  const agy = createFakeAgy((method, _params, self) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      self.emit(updateOf({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }));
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
        throw new Error("transient spawn crash");
      }
      return { connection: agy.connection, reason: "" };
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
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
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

  const prompts = agy.calls.filter((call) => call.method === "prompt");
  expect(prompts).toHaveLength(1);
  expect(JSON.stringify(prompts[0])).toContain("Do not drop me");
  const results = harness.emitted.filter((line) => line.type === "result");
  expect(results.map((line) => [line.user_message_uuid, line.is_error])).toEqual([["u-eof", false]]);
  expect(isAgyClosed).toBe(true);
  expect(isSessionEndCalled).toBe(true);
});

test("a failed read of skills or memory is made again at the next open, and a mode chosen meanwhile holds", async () => {
  const opened = Promise.withResolvers<void>();
  let skillAttempts = 0;
  let memoryAttempts = 0;
  // The first `agy` does not open, so the second `initialize` opens one again.
  const first = scriptedAgy({ refuse: () => "not today" });
  const second = scriptedAgy({ openHeld: opened.promise });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy: first });
  const deps = {
    ...startingInTurn(harness, [first, second]),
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
  await waitUntil(() => second.calls.length > 0, "the second open");
  stdin.push(controlLine("mode-during-open", { subtype: "set_permission_mode", mode: "plan" }));
  await waitUntil(() => findControlReply(harness.emitted, "mode-during-open") !== undefined);
  opened.resolve();
  await waitUntil(() => findControlReply(harness.emitted, "init-2") !== undefined);
  stdin.push(userLine("u-1"));
  stdin.end();
  await running;

  expect(second.briefs[0]).toContain("Retry worked.");
  expect(second.calls.find((call) => call.method === "prompt")?.params.isPlan).toBe(true);
  expect(JSON.stringify(findControlReply(harness.emitted, "init-2"))).toContain("recovered");
});
