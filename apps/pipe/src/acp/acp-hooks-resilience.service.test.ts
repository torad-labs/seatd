import { expect, test } from "bun:test";
import { createSessionHarness } from "./_acp-fake.ts";
import { createFakeAgy } from "./_acp-fake-connection.ts";
import { commandHook, settingsOf } from "./_acp-hooks-scene.ts";
import type { AcpSessionDeps } from "./acp.types.ts";
import { createOpenCards } from "./acp-card-close.service.ts";
import { EMPTY_USAGE } from "./acp-control.policy.ts";
import { createDesktopGrants } from "./acp-desktop-grants.service.ts";
import { admitTypedLine, admittedVerdictOf } from "./acp-hook-admission.service.ts";
import type { HookRunInput, HookRunner } from "./acp-hook-edge.types.ts";
import { createHookSessionState } from "./acp-hook-runs.service.ts";
import { hookTableOf } from "./acp-hook-settings.policy.ts";
import { runSessionEnd, runSessionStart } from "./acp-hooks.service.ts";
import { sessionInteractionTrace } from "./acp-interaction.service.ts";
import { EMPTY_SHARE } from "./acp-mcp-share.policy.ts";
import { createQueue } from "./acp-scheduler.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { sessionRecordLifetime } from "./acp-session-record-lifetime.service.ts";
import { createTurnSteerState } from "./acp-turn-steer.service.ts";

/*
 * Resilience tests for `acp-hooks.service.ts` and `acp-hook-admission.service.ts`:
 * - `runSessionStart` catches and logs errors before dispatch without crashing the caller, and keeps
 *   `hasStarted === false` so `SessionEnd` does not run for an unstarted session and a retry can succeed;
 * - a throwing `onSettled` callback in `admitTypedLine` is isolated so `session.admitting` never stays
 *   permanently rejected and subsequent `UserPromptSubmit` hooks continue to run.
 */

const EMPTY_CONTEXT = {
  contextUsed: undefined,
  baseline: undefined,
  firstPrompt: undefined,
  claudeMemory: undefined,
};
const EMPTY_PARSED_MCP = { external: [], sdkNames: [], allNames: [], manifests: new Map() };

const BASE_FIELDS = {
  discovered: undefined,
  live: undefined,
  liveOpening: undefined,
  unusableReason: undefined,
  bridge: undefined,
  bridgeOpening: undefined,
  hasEmittedSystemInit: false,
  pendingHandoff: undefined,
  pendingSkillsRefresh: undefined,
  desktopPrompt: undefined,
  modelIds: undefined,
  wakeup: undefined,
  isTurnRunning: false,
  isFinalizingTurn: false,
  hasTurnDrawnOutput: false,
  isClosed: false,
};

function minimalSessionState(deps: AcpSessionDeps): AcpSessionState {
  const earlySessionId = deps.launch.resume ?? deps.launch.sessionId ?? deps.uuid();
  return {
    ...BASE_FIELDS,
    deps,
    cwd: deps.cwd,
    addedFolders: [],
    places: {},
    mcpShare: EMPTY_SHARE,
    serversOff: new Set(),
    pendingPermissions: createOpenCards(),
    waitingAsks: new Set(),
    desktopGrants: createDesktopGrants(),
    desktopHooks: [],
    pendingHookCalls: new Map(),
    pendingMcpCalls: new Map(),
    sdkManifests: new Map(),
    relayedListings: new Map(),
    relayedInitializes: new Map(),
    handedServers: [],
    queuedActions: createQueue(),
    pendingImmediate: new Set(),
    sessionRecord: sessionRecordLifetime(deps.openSessionRecord(earlySessionId), earlySessionId),
    earlySessionId,
    interaction: sessionInteractionTrace(deps, earlySessionId),
    steer: createTurnSteerState(),
    openingConnections: new Set(),
    appliedMcp: [],
    ownMcpServers: [],
    lastParsedMcp: EMPTY_PARSED_MCP,
    mcpRefreshChain: Promise.resolve(),
    currentModel: deps.launch.model ?? `${deps.prefix}default`,
    currentEffort: deps.launch.effort,
    permissionMode: deps.launch.permissionMode,
    resumeSessionId: deps.launch.resume,
    lastUsage: EMPTY_USAGE,
    context: { ...EMPTY_CONTEXT },
    pendingTranscriptFlush: Promise.resolve(),
    cancellingMessageUuids: new Map(),
    hookEnv: {},
    hookState: createHookSessionState(),
    ensureLive: (): Promise<undefined> => Promise.resolve(undefined),
    kickActions: (): void => undefined,
    serveReadyControl: (): boolean => false,
    wakeAfterCards: (): void => undefined,
  };
}

test("runSessionStart catches pre-dispatch errors without crashing and keeps hasStarted false until dispatch", async () => {
  const ran: string[] = [];
  let shouldFailEnv = true;
  const runner: HookRunner = {
    run: (input: HookRunInput) => {
      ran.push(input.command);
      return Promise.resolve({ exitCode: 0, stdout: "", stderr: "", isTimedOut: false });
    },
    openEnvFile: () => {
      if (shouldFailEnv) {
        shouldFailEnv = false;
        return Promise.reject(new Error("runtime dir exploded"));
      }
      return Promise.resolve(undefined);
    },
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
  expect(state.hookState.hasStarted).toBe(false);
  expect(ran).toEqual([]);
  expect(logs.some((line) => line.includes("runtime dir exploded"))).toBe(true);

  await runSessionStart(state);
  expect(state.hookState.hasStarted).toBe(true);
  expect(ran).toEqual(["start-hook"]);

  const failedState = minimalSessionState({
    ...harness.deps,
    hooks: {
      table,
      runner: {
        ...runner,
        openEnvFile: () => Promise.reject(new Error("always broken")),
      },
    },
    log: (line: string): void => {
      logs.push(line);
    },
  });
  await runSessionStart(failedState);
  expect(failedState.hookState.hasStarted).toBe(false);
  await runSessionEnd(failedState);
  expect(ran).toEqual(["start-hook"]);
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
