import { expect, test } from "bun:test";
import { createFakeAgy, createSessionHarness, ROSTER_RESULT } from "./_acp-fake.ts";
import type { AcpSessionDeps, WakeupTranscriptStep, WakeupWatcher, WakeupWatchPort } from "./acp.types.ts";
import { EMPTY_USAGE } from "./acp-control.policy.ts";
import { createHookSessionState } from "./acp-hook-runs.service.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";
import { openLiveAcpSession } from "./acp-open.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { sessionRecordLifetime } from "./acp-session-record-lifetime.service.ts";
import { createTurnSteerState } from "./acp-turn-steer.service.ts";
import { createWakeupCoordinator } from "./acp-wakeup.service.ts";

/*
 * Verifies `WakeupCoordinator.detachLive()` when `agy` dies during an active unsolicited self-turn:
 * emits the turn's `result` (`endTurn`), transitions Desktop to `idle`, marks the session record not busy,
 * and stops the active wakeup watcher cleanly.
 */

const LONG_IDLE_MS = 60_000;
/** The step `agy` records as it goes on with work of its own, which opens its turn: ACP alone opens none. */
const OWN_STEP: WakeupTranscriptStep = {
  kind: "planner",
  thinking: "",
  content: "In-flight background reply.",
  toolCalls: [{ name: "run_command", input: wireObject([["CommandLine", "make build"]]) }],
  usage: undefined,
};

const BASE_FIELDS = {
  discovered: undefined,
  live: undefined,
  liveOpening: undefined,
  unusableReason: undefined,
  bridge: undefined,
  bridgeOpening: undefined,
  hasEmittedSystemInit: false,
  isRosterSettled: false,
  pendingHandoff: undefined,
  pendingBridgeGuidance: undefined,
  pendingSkillsRefresh: undefined,
  desktopPrompt: undefined,
  modelIds: undefined,
  contextWindowOverride: undefined,
  wakeup: undefined,
  isTurnRunning: false,
  hasTurnDrawnOutput: false,
  isClosed: false,
};

function minimalSessionState(deps: AcpSessionDeps): AcpSessionState {
  const earlySessionId = deps.launch.resume ?? deps.launch.sessionId ?? deps.uuid();
  return {
    ...BASE_FIELDS,
    deps,
    pendingPermissions: new Map(),
    approvedSessionPlaces: new Set(),
    pendingMcpCalls: new Map(),
    sdkManifests: new Map(),
    relayedListings: new Map(),
    relayedInitializes: new Map(),
    handedServers: [],
    queuedActions: [],
    pendingImmediate: new Set(),
    sessionRecord: sessionRecordLifetime(deps.openSessionRecord(earlySessionId), earlySessionId),
    earlySessionId,
    steer: createTurnSteerState(),
    openingConnections: new Set(),
    commands: [],
    appliedMcp: [],
    ownMcpServers: [],
    lastParsedMcp: { external: [], sdkNames: [], allNames: [], manifests: new Map() },
    mcpRefreshChain: Promise.resolve(),
    currentModel: deps.launch.model ?? `${deps.prefix}default`,
    currentEffort: deps.launch.effort,
    permissionMode: deps.launch.permissionMode,
    resumeSessionId: deps.launch.resume,
    rosterSettled: Promise.withResolvers<void>(),
    lastUsage: EMPTY_USAGE,
    context: { contextUsed: undefined, baseline: undefined, firstPrompt: undefined, claudeMemory: undefined },
    pendingTranscriptFlush: Promise.resolve(),
    cancellingMessageUuids: new Map(),
    hookEnv: {},
    hookState: createHookSessionState(),
    ensureLive: (): Promise<undefined> => Promise.resolve(undefined),
    kickActions: (): void => undefined,
  };
}

function countingWakeupPort(): {
  readonly port: WakeupWatchPort;
  readonly stops: number[];
  written(step: WakeupTranscriptStep): void;
} {
  const stops: number[] = [];
  let sink: ((step: WakeupTranscriptStep) => void) | undefined;
  return {
    stops,
    written: (step: WakeupTranscriptStep): void => sink?.(step),
    port: {
      watch: (options: Parameters<WakeupWatchPort["watch"]>[0]): WakeupWatcher => {
        sink = options.onStep;
        return {
          pause: (): void => undefined,
          resumeFromEnd: (): Promise<void> => Promise.resolve(),
          pollNow: (): Promise<void> => Promise.resolve(),
          stop: (): void => {
            stops.push(1);
          },
        };
      },
    },
  };
}

test("detachLive closes an active unsolicited self-turn, writes idle/not-busy, and stops the watcher", async () => {
  const counter = countingWakeupPort();
  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    wakeupWatch: counter.port,
    unsolicitedIdleMs: LONG_IDLE_MS,
  });
  const state = minimalSessionState(harness.deps);
  const wakeup = createWakeupCoordinator(state);
  state.wakeup = wakeup;

  const opened = await openLiveAcpSession(harness.deps, {
    sessionId: state.earlySessionId,
    hookEnv: {},
    acpServers: [],
    mcpFolderServers: [],
    serverNames: [],
    brief: () => undefined,
    mcp: { applied: [], toolsListedAt: () => undefined },
    currentModel: state.currentModel,
    currentEffort: state.currentEffort,
    permissionMode: state.permissionMode,
    sessionRecord: state.sessionRecord,
    commands: () => [],
    onConnection: (): void => undefined,
  });
  expect(opened.live).toBeDefined();
  if (opened.live === undefined) {
    return;
  }
  state.live = opened.live;
  wakeup.attachLive(opened.live);

  wakeup.onUnsolicitedAcpUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "In-flight background reply." },
  });
  counter.written(OWN_STEP);
  expect(wakeup.isSelfTurnActive()).toBe(true);

  wakeup.detachLive?.();

  expect(wakeup.isSelfTurnActive()).toBe(false);
  expect(counter.stops).toHaveLength(1);
  expect(harness.emitted.filter((line) => line.type === "result")).toHaveLength(1);
  const stateChanges = harness.emitted
    .filter((line) => line.type === "system" && line.subtype === "session_state_changed")
    .map((line) => stringField(line, "state"));
  expect(stateChanges).toEqual(["running", "idle"]);
  expect(harness.records.at(-1)?.isBusy).toBe(false);
});
