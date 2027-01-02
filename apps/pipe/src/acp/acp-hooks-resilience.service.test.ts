import { expect, test } from "bun:test";
import { createSessionHarness } from "./_acp-fake.ts";
import { createFakeAgy } from "./_acp-fake-connection.ts";
import { commandHook, settingsOf } from "./_acp-hooks-scene.ts";
import { minimalSessionState } from "./_acp-wakeup-detach-harness.ts";
import { admitTypedLine, admittedVerdictOf } from "./acp-hook-admission.service.ts";
import type { HookRunInput, HookRunner } from "./acp-hook-edge.types.ts";
import { hookTableOf } from "./acp-hook-settings.policy.ts";
import { runSessionEnd, runSessionStart } from "./acp-hooks.service.ts";

/*
 * Resilience tests for `acp-hooks.service.ts` and `acp-hook-admission.service.ts`:
 * - `runSessionStart` logs a failure around its hooks without failing the caller, so the session still opens and gets
 *   its `SessionEnd`;
 * - a throwing `onSettled` callback in `admitTypedLine` is isolated so `session.admitting` never stays
 *   permanently rejected and subsequent `UserPromptSubmit` hooks continue to run.
 */

test("a SessionStart whose exports cannot be read is logged; the session goes on and still gets its SessionEnd", async () => {
  const ran: string[] = [];
  const runner: HookRunner = {
    run: (input: HookRunInput) => {
      ran.push(input.command);
      return Promise.resolve({ exitCode: 0, stdout: "", stderr: "", isTimedOut: false });
    },
    openEnvFile: () =>
      Promise.resolve({
        path: "/tmp/hook-env",
        exports: () => Promise.reject(new Error("env file unreadable")),
        remove: () => Promise.resolve(),
      }),
  };
  const table = hookTableOf(
    settingsOf([
      ["SessionStart", [commandHook("start-hook")]],
      ["SessionEnd", [commandHook("end-hook")]],
    ]),
  );
  const logs: string[] = [];
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy: createFakeAgy(() => ({ kind: "result", result: {} })),
  });
  const state = minimalSessionState({
    ...harness.deps,
    hooks: { table, runner },
    log: (line: string): void => {
      logs.push(line);
    },
  });

  await runSessionStart(state);
  await runSessionEnd(state);

  expect(logs.some((line) => line.includes("env file unreadable"))).toBe(true);
  expect(ran).toEqual(["start-hook", "end-hook"]);
});

test("admitTypedLine isolates throwing onSettled callbacks so subsequent prompts still run hooks", async () => {
  const runner: HookRunner = {
    run: (input: HookRunInput) => {
      if (input.stdin.includes("/block-me")) {
        return Promise.resolve({
          exitCode: 0,
          stdout: JSON.stringify({ decision: "block", reason: "blocked second prompt" }),
          stderr: "",
          isTimedOut: false,
        });
      }
      return Promise.resolve({ exitCode: 0, stdout: "", stderr: "", isTimedOut: false });
    },
    openEnvFile: () => Promise.resolve(undefined),
  };
  const table = hookTableOf(settingsOf([["UserPromptSubmit", [commandHook("gate")]]]));
  const logs: string[] = [];
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy: createFakeAgy(() => ({ kind: "result", result: {} })),
  });
  const state = minimalSessionState({
    ...harness.deps,
    hooks: { table, runner },
    log: (line: string): void => {
      logs.push(line);
    },
  });

  const firstLine = { type: "user", uuid: "u-1", message: { role: "user", content: "first" } };
  const secondLine = { type: "user", uuid: "u-2", message: { role: "user", content: "/block-me" } };

  admitTypedLine(state, firstLine, (): void => {
    throw new Error("boom in settle callback");
  });
  const secondVerdicts: string[] = [];
  admitTypedLine(state, secondLine, (verdict): void => {
    secondVerdicts.push(verdict.kind);
  });

  const secondVerdict = await admittedVerdictOf(state, {
    kind: "user",
    line: secondLine,
    uuid: "u-2",
    isQueued: false,
    origin: { kind: "human" },
  });
  await state.hookState.admitting;

  expect(secondVerdict).toEqual({ kind: "block", reason: "blocked second prompt" });
  expect(secondVerdicts).toEqual(["block"]);
  expect(logs.some((line) => line.includes("boom in settle callback"))).toBe(true);
});
