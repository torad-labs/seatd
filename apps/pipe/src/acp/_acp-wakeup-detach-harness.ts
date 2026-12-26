import { createSessionHarness } from "./_acp-fake.ts";
import { createFakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import type { AcpSessionDeps, WakeupWatcher, WakeupWatchPort } from "./acp.types.ts";
import { EMPTY_USAGE } from "./acp-control.policy.ts";
import { createHookSessionState } from "./acp-hook-runs.service.ts";
import { sessionInteractionTrace } from "./acp-interaction.service.ts";
import { EMPTY_SHARE } from "./acp-mcp-share.policy.ts";
import { openLiveAcpSession } from "./acp-open.service.ts";
import { createQueue } from "./acp-scheduler.service.ts";
import { createSessionCollections } from "./acp-session-collections.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { sessionRecordLifetime } from "./acp-session-record-lifetime.service.ts";
import { createTurnSteerState } from "./acp-turn-steer.service.ts";
import { createWakeupCoordinator } from "./acp-wakeup.service.ts";

/*
 * In-memory harness for the wakeup-detach tests: a minimal session state, wakeup watch ports that count or throw
 * on `stop`, a log-collecting deps bag, and a helper that opens a session seeded with an unsolicited self-turn.
 * Shared by `acp-wakeup-detach.service.test.ts` and `acp-wakeup-detach-throw.service.test.ts`.
 */

const LONG_IDLE_MS = 60_000;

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
    ...createSessionCollections(),
    deps,
    cwd: deps.cwd,
    addedFolders: [],
    mcpShare: EMPTY_SHARE,
    handedServers: [],
    queuedActions: createQueue(),
    pendingImmediate: new Set(),
    sessionRecord: sessionRecordLifetime(deps.openSessionRecord(earlySessionId), earlySessionId),
    earlySessionId,
    steer: createTurnSteerState(),
    interaction: sessionInteractionTrace(deps, earlySessionId),
    openingConnections: new Set(),
    appliedMcp: [],
    ownMcpServers: [],
    lastParsedMcp: { external: [], sdkNames: [], allNames: [], manifests: new Map() },
    mcpRefreshChain: Promise.resolve(),
    currentModel: deps.launch.model ?? `${deps.prefix}default`,
    currentEffort: deps.launch.effort,
    permissionMode: deps.launch.permissionMode,
    resumeSessionId: deps.launch.resume,
    lastUsage: EMPTY_USAGE,
    context: { contextUsed: undefined, baseline: undefined, firstPrompt: undefined, claudeMemory: undefined },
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

function countingWakeupPort(): { readonly port: WakeupWatchPort; readonly stops: number[] } {
  const stops: number[] = [];
  return {
    stops,
    port: {
      watch: (): WakeupWatcher => ({
        resumeFromEnd: (): Promise<void> => Promise.resolve(),
        pollNow: (): Promise<void> => Promise.resolve(),
        stop: (): void => {
          stops.push(1);
        },
      }),
    },
  };
}

function throwingWakeupPort(failure: Error): {
  readonly port: WakeupWatchPort;
  readonly stops: number[];
} {
  const stops: number[] = [];
  return {
    stops,
    port: {
      watch: (): WakeupWatcher => ({
        resumeFromEnd: (): Promise<void> => Promise.resolve(),
        pollNow: (): Promise<void> => Promise.resolve(),
        stop: (): void => {
          stops.push(1);
          throw failure;
        },
      }),
    },
  };
}

/** A deps bag collecting log lines, for a test that asserts a detach-step failure is logged. */
function collectLogs(harness: ReturnType<typeof createSessionHarness>): {
  readonly deps: typeof harness.deps;
  readonly lines: string[];
} {
  const lines: string[] = [];
  return {
    deps: {
      ...harness.deps,
      log: (line: string): void => {
        lines.push(line);
      },
    },
    lines,
  };
}

/**
 * Opens a session whose wakeup watch is attached and whose `agy` is mid-unsolicited self-turn, as it is when the
 * agent dies holding an owed reply. Pass `resume` to open against a prior transcript.
 */
async function openDetachHarness(options: {
  readonly resume?: string;
  readonly existingTranscript?: string;
  readonly port: WakeupWatchPort;
  readonly unsolicitedIdleMs?: number;
}): Promise<{
  readonly harness: ReturnType<typeof createSessionHarness>;
  readonly logs: { readonly deps: AcpSessionDeps; readonly lines: string[] };
  readonly state: AcpSessionState;
  readonly wakeup: ReturnType<typeof createWakeupCoordinator>;
  readonly live: NonNullable<AcpSessionState["live"]>;
}> {
  const agy = createFakeAgy((method) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    return { kind: "result", result: {} };
  });
  const argv = ["--model=claude-antigravity--gem-4-neon"];
  if (options.resume !== undefined) {
    argv.push(`--resume=${options.resume}`);
  }
  const transcriptFields: { existingTranscript?: string } = {};
  if (options.existingTranscript !== undefined) {
    transcriptFields.existingTranscript = options.existingTranscript;
  }
  const harness = createSessionHarness({
    argv,
    agy,
    wakeupWatch: options.port,
    unsolicitedIdleMs: options.unsolicitedIdleMs ?? LONG_IDLE_MS,
    ...transcriptFields,
  });
  const logs = collectLogs(harness);
  const state = minimalSessionState(logs.deps);
  const wakeup = createWakeupCoordinator(state);
  state.wakeup = wakeup;
  const resumeFields: { resumeSessionId?: string } = {};
  if (options.resume !== undefined) {
    resumeFields.resumeSessionId = options.resume;
  }
  const opened = await openLiveAcpSession(logs.deps, {
    sessionId: state.earlySessionId,
    ...resumeFields,
    hookEnv: {},
    mcpFolderServers: [],
    serverNames: [],
    startSettings: () => ({}),
    cwd: () => "/workspace/project",
    brief: () => undefined,
    toGive: (): ReadonlySet<string> => new Set(),
    mcp: { applied: [], toolsListedAt: () => undefined },
    currentModel: state.currentModel,
    currentEffort: state.currentEffort,
    permissionMode: state.permissionMode,
    sessionRecord: state.sessionRecord,
    commands: () => [],
    onConnection: (): void => undefined,
  });
  if (opened.live === undefined) {
    throw new Error("expected the session to open");
  }
  state.live = opened.live;
  wakeup.attachLive(opened.live);
  wakeup.onUnsolicitedUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Unsolicited step from a dying agy." },
  });
  return { harness, logs, state, wakeup, live: opened.live };
}

export {
  collectLogs,
  countingWakeupPort,
  LONG_IDLE_MS,
  minimalSessionState,
  openDetachHarness,
  throwingWakeupPort,
};
