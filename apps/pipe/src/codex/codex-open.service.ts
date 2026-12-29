import type { JsonRecord, ParsedMcpServers, TranscriptStore } from "../acp/acp.types.ts";
import { describeError } from "../acp/acp-error.policy.ts";
import { systemInitFrame } from "../acp/acp-frames.policy.ts";
import { gatewayModelsNoteForServer } from "../acp/acp-gateway-models.policy.ts";
import { agyMcpServersOf } from "../acp/acp-mcp.policy.ts";
import type { SdkCaller } from "../acp/acp-sdk-bridge.types.ts";
import { appendUserSessionTitle, lastUserSessionTitle } from "../acp/acp-session-title.service.ts";
import { lastUuidOfTranscript } from "../acp/acp-transcript.policy.ts";
import { createTurnDrawer } from "../acp/acp-turn.service.ts";
import { taskFrameToldOf } from "../translators/desktop-task-row-call.policy.ts";
import type { CodexConnection, CodexRoster, CodexState, LiveCodex } from "./codex.types.ts";
import { tellUntoldQueued } from "./codex-command-lifecycle.service.ts";
import { forwardSdkToDesktop } from "./codex-events.service.ts";
import { codexRosterFrom, greetCodex } from "./codex-greeting.service.ts";
import { drainCodexIncoming } from "./codex-incoming.service.ts";
import { codexBridgeReshapeOf } from "./codex-mcp-reshape.policy.ts";
import {
  codexMcpRowsOf,
  codexServerNameOf,
  codexServerNamesOf,
  mcpToOpenOf,
  wantedMcpOf,
} from "./codex-mcp-servers.policy.ts";
import { owedOnOpenOf } from "./codex-owed.policy.ts";
import type { CodexPlace } from "./codex-permission.policy.ts";
import { desktopCodexModelOf, upstreamCodexModelOf } from "./codex-protocol.policy.ts";
import { answerRestartWaiters, askToRestart, isRestartDue } from "./codex-restart.service.ts";
import { endCodexToRestart } from "./codex-restart-end.service.ts";
import { recordUnrecordedStops } from "./codex-stopped.service.ts";
import { type EarlierThread, openCodexThread } from "./codex-thread.service.ts";

/*
 * Codex `app-server` startup for `seatd-pipe --codex`, and its restart on the same thread for a change it takes only as
 * it starts (`codex-restart.service.ts`).
 */

async function publishCodexRecord(
  state: CodexState,
  files: {
    readonly sessionId: string;
    readonly transcript: TranscriptStore;
    readonly existing: string | undefined;
  },
): Promise<void> {
  const { sessionId, transcript, existing } = files;
  const pending = state.pendingSessionTitle;
  if (pending !== undefined && state.earlySessionId !== sessionId) {
    await appendUserSessionTitle(transcript, { sessionId, title: pending });
  }
  await state.sessionRecord.write({
    isBusy: false,
    sessionId,
    userTitle: pending ?? lastUserSessionTitle(existing, state.deps.now()),
  });
  state.pendingSessionTitle = undefined;
}

async function finalizeLiveCodex(
  state: CodexState,
  options: {
    readonly connection: CodexConnection;
    readonly threadId: string;
    readonly isResumed: boolean;
    readonly lastSyncedUuid: string | null | undefined;
    readonly roster: CodexRoster;
    readonly openedMcp: Map<string, string>;
    readonly place: CodexPlace;
  },
): Promise<LiveCodex> {
  const resumeId = state.resumeSessionId ?? state.deps.launch.resume;
  const sessionId = resumeId ?? state.deps.launch.sessionId ?? options.threadId;
  const transcript = state.deps.openTranscript(sessionId);
  const existing = await transcript.readExisting();
  const owed = owedOnOpenOf(existing, { ...options, resumeId }, state.pendingHandoff);
  state.pendingHandoff = owed.handoff;
  state.stoppedAhead = owed.stopped;
  const drawer = createTurnDrawer({
    owner: {
      sessionId,
      cwd: state.deps.cwd,
      version: state.deps.launch.version,
      entrypoint: "claude-desktop",
    },
    transcript,
    parentSessionId: options.threadId,
    now: () => state.deps.now(),
    uuid: () => state.deps.uuid(),
    // Codex has no translator: a task's row is put under the call Desktop is told it by as the frame leaves.
    writeLine: (line: JsonRecord): void => state.deps.writeLine(taskFrameToldOf(state.taskCalls, line)),
  });
  drawer.setParentUuid(lastUuidOfTranscript(existing));
  const { sessionRecord } = state;
  await publishCodexRecord(state, { sessionId, transcript, existing });
  const held = { agySessionId: options.threadId, lastSyncedUuid: owed.held };
  await state.deps.sessionMap?.write(sessionId, held);
  state.openedMcp = options.openedMcp;
  state.resumeSessionId = sessionId;
  state.resumeThreadId = options.threadId;
  state.isThreadLeft = false;
  const live: LiveCodex = {
    connection: options.connection,
    threadId: options.threadId,
    sessionId,
    transcript,
    sessionRecord,
    drawer,
    roster: options.roster,
    place: options.place,
    unknownNoticesLogged: new Set(),
    commands: new Map(),
    agents: new Map(),
    steps: new Map(),
  };
  state.live = live;
  announceLiveCodex(state, live);
  return live;
}

/**
 * Names the session to Desktop once, in `system/init`, when its first Codex is live; then tells `queued` for the
 * messages that waited for that name (`codex-command-lifecycle.service.ts`).
 */
function announceLiveCodex(state: CodexState, live: LiveCodex): void {
  if (!state.hasEmittedSystemInit) {
    state.hasEmittedSystemInit = true;
    state.deps.writeLine(
      systemInitFrame(
        { sessionId: live.sessionId, uuid: () => state.deps.uuid() },
        {
          cwd: state.cwd,
          model: state.currentModel,
          permissionMode: state.permissionMode,
          commands: [],
          version: state.deps.launch.version,
          mcpServers: codexMcpRowsOf(state),
        },
      ),
    );
  }
  tellUntoldQueued(state);
}

/** The servers Codex is to be opened with, with the bridge Desktop's own ones are reached through running. */
async function prepareCodexMcp(state: CodexState): Promise<ParsedMcpServers> {
  const wanted = wantedMcpOf(state);
  if (wanted.sdkNames.length > 0 && state.bridge === undefined) {
    state.bridge = await state.deps.startSdkBridge({
      hostSessionId: state.deps.hostSessionId,
      forward: (serverName: string, message: JsonRecord, caller?: SdkCaller) =>
        forwardSdkToDesktop(state, serverName, { message, caller }),
      manifestOf: (serverName: string) => state.sdkManifests.get(serverName),
      reshape: codexBridgeReshapeOf({
        manifestOf: (serverName: string) => state.sdkManifests.get(serverName),
        extraInstructionsOf: (serverName: string) =>
          gatewayModelsNoteForServer(serverName, state.gatewayModelsNote),
      }),
    });
  }
  return wanted;
}

function resolveCodexModel(state: CodexState, roster: CodexRoster): string | undefined {
  const defaultPlaceholder = `${state.deps.prefix}default`;
  if (state.currentModel === defaultPlaceholder && state.deps.launch.model === undefined) {
    const upstream = upstreamCodexModelOf(undefined, roster, state.deps.prefix);
    if (upstream !== undefined) {
      state.currentModel = desktopCodexModelOf(upstream, state.deps.prefix);
    }
    return upstream;
  }
  return upstreamCodexModelOf(state.currentModel, roster, state.deps.prefix);
}

function failOpen(state: CodexState, connection: CodexConnection, reason: string): undefined {
  state.unusableReason = reason;
  connection.close();
}

/**
 * The thread the session goes on with, and what the session map says it holds. A fork that keeps the whole
 * conversation copies the thread of the session it began from, so Codex remembers it as its own. One that keeps part
 * of it, as a rewound session does, has none: Codex is told the kept part as text.
 */
async function earlierThreadOf(state: CodexState): Promise<{
  readonly earlier: EarlierThread | undefined;
  readonly lastSyncedUuid: string | null | undefined;
}> {
  const { launch, sessionMap } = state.deps;
  const resumeId = state.resumeSessionId ?? launch.resume;
  if (resumeId === undefined || state.isThreadLeft) {
    return { earlier: undefined, lastSyncedUuid: undefined };
  }
  const own = await sessionMap?.read(resumeId);
  const threadId = own?.agySessionId ?? state.resumeThreadId;
  if (threadId !== undefined) {
    return { earlier: { threadId, isForked: false }, lastSyncedUuid: own?.lastSyncedUuid };
  }
  if (launch.fork !== undefined && launch.fork.through === undefined) {
    const forked = await sessionMap?.read(launch.fork.from);
    if (forked !== undefined) {
      return {
        earlier: { threadId: forked.agySessionId, isForked: true },
        lastSyncedUuid: forked.lastSyncedUuid,
      };
    }
  }
  return { earlier: undefined, lastSyncedUuid: undefined };
}

async function openCodex(state: CodexState): Promise<LiveCodex | undefined> {
  // What this Codex is given: a change made while it opens is not among it, and is owed another restart.
  const openedMcp = mcpToOpenOf(state);
  const mcpServers = await prepareCodexMcp(state);
  state.codexServerNames = codexServerNamesOf(mcpServers.allNames);
  const desktopServers = mcpServers.sdkNames.map((server) => codexServerNameOf(state, server));
  const started = await state.deps.startCodex({
    cwd: state.cwd,
    launch: state.deps.launch,
    mcpServers: agyMcpServersOf(mcpServers, state.bridge).map((server) => ({
      ...server,
      name: codexServerNameOf(state, server.name),
    })),
    desktopServers,
  });
  if (started.connection === undefined) {
    state.unusableReason = started.reason;
    return undefined;
  }
  const { connection } = started;
  drainCodexIncoming(state, connection);
  if (!(await greetCodex(connection))) {
    return failOpen(state, connection, `codex initialize failed: ${connection.lastWords()}`);
  }
  const roster = await codexRosterFrom(connection);
  const upstreamModel = resolveCodexModel(state, roster);
  const { earlier, lastSyncedUuid } = await earlierThreadOf(state);
  const opened = await openCodexThread(state, connection, { model: upstreamModel, earlier, desktopServers });
  if (opened.threadId === undefined) {
    return failOpen(state, connection, opened.error ?? "codex returned no thread id");
  }
  state.unusableReason = undefined;
  try {
    return await finalizeLiveCodex(state, {
      connection,
      threadId: opened.threadId,
      isResumed: opened.isResumed,
      lastSyncedUuid,
      roster,
      place: opened.place,
      openedMcp,
    });
  } catch (error: unknown) {
    connection.close();
    throw error;
  }
}

/**
 * Returns the live thread, starting `codex app-server` when there is none, and restarting it when a change to what it
 * is started with is due and all it runs may be ended. Called only while no turn runs. A failed start is reported for this turn and retried on the
 * next, and it stops the child it started so no process or stream reader outlives the attempt.
 */
async function ensureLiveCodex(state: CodexState): Promise<LiveCodex | undefined> {
  if (state.live !== undefined) {
    if (!isRestartDue(state)) {
      return state.live;
    }
    await endCodexToRestart(state, state.live);
  }
  return state.live ?? (await openCodex(state));
}

/**
 * With nothing left to run: restarts Codex if a change is due, until it holds the latest one, and otherwise asks about
 * the work a change waits for. With no Codex running, one is started only for a change whose answer waits for it. Every
 * change that waits is answered by the end of it, one Desktop closed its input on included.
 */
async function settleCodexRestart(state: CodexState): Promise<void> {
  if (state.isDesktopInputClosed) {
    answerRestartWaiters(state);
    return;
  }
  if (isRestartDue(state) && (state.live !== undefined || state.restartWaiters.length > 0)) {
    state.restarting ??= { isStopTaken: false };
    let live: LiveCodex | undefined;
    try {
      live = await ensureLiveCodex(state);
      if (live !== undefined) {
        await recordUnrecordedStops(state, live);
      }
    } catch (error: unknown) {
      state.unusableReason = describeError(error);
      state.deps.log(`seatd-pipe --codex: restarting codex failed: ${state.unusableReason}`);
    }
    if (live === undefined) {
      answerRestartWaiters(state);
      return;
    }
    await settleCodexRestart(state);
    return;
  }
  askToRestart(state);
  answerRestartWaiters(state);
}

export { ensureLiveCodex, settleCodexRestart };
