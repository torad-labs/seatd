import type { JsonRecord, ParsedMcpServers, TranscriptStore } from "../acp/acp.types.ts";
import { bridgeClientInfoOf } from "../acp/acp-client-info.policy.ts";
import { describeError } from "../acp/acp-error.policy.ts";
import { systemInitFrame } from "../acp/acp-frames.policy.ts";
import { gatewayModelsNoteForServer } from "../acp/acp-gateway-models.policy.ts";
import { agyMcpServersOf } from "../acp/acp-mcp.policy.ts";
import type { SdkCaller } from "../acp/acp-sdk-bridge.types.ts";
import { appendUserSessionTitle, lastUserSessionTitle } from "../acp/acp-session-title.service.ts";
import { lastUuidOfTranscript } from "../acp/acp-transcript.policy.ts";
import { createTurnDrawer } from "../acp/acp-turn.service.ts";
import type { CodexConnection, CodexRoster, CodexState, LiveCodex } from "./codex.types.ts";
import { tellUntoldQueued } from "./codex-command-lifecycle.service.ts";
import { forwardSdkToDesktop } from "./codex-events.service.ts";
import { drainCodexIncoming } from "./codex-incoming.service.ts";
import { codexBridgeReshapeOf } from "./codex-mcp-reshape.policy.ts";
import { codexMcpRowsOf, mcpToOpenOf, wantedMcpOf } from "./codex-mcp-servers.policy.ts";
import { owedOnOpenOf } from "./codex-owed.policy.ts";
import type { CodexPlace } from "./codex-permission.policy.ts";
import {
  CODEX_DEFAULT_CONTEXT_WINDOW,
  codexRosterOf,
  desktopCodexModelOf,
  upstreamCodexModelOf,
} from "./codex-protocol.policy.ts";
import { answerRestartWaiters, askToRestart, isRestartDue } from "./codex-restart.service.ts";
import { endCodexToRestart } from "./codex-restart-end.service.ts";
import { recordUnrecordedStops } from "./codex-stopped.service.ts";
import { openCodexThread } from "./codex-thread.service.ts";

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
    writeLine: (line: JsonRecord): void => state.deps.writeLine(line),
  });
  drawer.setParentUuid(lastUuidOfTranscript(existing));
  const { sessionRecord } = state;
  await publishCodexRecord(state, { sessionId, transcript, existing });
  const held = { agySessionId: options.threadId, lastSyncedUuid: owed.held };
  await state.deps.sessionMap?.write(sessionId, held);
  state.openedMcp = options.openedMcp;
  state.resumeSessionId = sessionId;
  state.resumeThreadId = options.threadId;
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

async function openCodex(state: CodexState): Promise<LiveCodex | undefined> {
  // What this Codex is given: a change made while it opens is not among it, and is owed another restart.
  const openedMcp = mcpToOpenOf(state);
  const mcpServers = await prepareCodexMcp(state);
  const started = await state.deps.startCodex({
    cwd: state.cwd,
    launch: state.deps.launch,
    mcpServers: agyMcpServersOf(mcpServers, state.bridge),
    desktopServers: mcpServers.sdkNames,
  });
  if (started.connection === undefined) {
    state.unusableReason = started.reason;
    return undefined;
  }
  const { connection } = started;
  drainCodexIncoming(state, connection);
  const hello = await connection.request("initialize", {
    clientInfo: bridgeClientInfoOf({ hasTitle: true }),
    // Codex takes its background-terminal requests only from a client that says this; it changes nothing else.
    capabilities: { experimentalApi: true },
  });
  if (hello.kind !== "result") {
    return failOpen(state, connection, `codex initialize failed: ${connection.lastWords()}`);
  }
  connection.notify("initialized", {});
  const roster = await codexRosterFrom(connection);
  const upstreamModel = resolveCodexModel(state, roster);
  const resumeId = state.resumeSessionId ?? state.deps.launch.resume;
  let mapped: { readonly agySessionId: string; readonly lastSyncedUuid: string | null } | undefined;
  if (resumeId !== undefined) {
    mapped = await state.deps.sessionMap?.read(resumeId);
  }
  const opened = await openCodexThread(state, connection, {
    model: upstreamModel,
    resumeThreadId: mapped?.agySessionId ?? state.resumeThreadId,
  });
  if (opened.threadId === undefined) {
    return failOpen(state, connection, opened.error ?? "codex returned no thread id");
  }
  state.unusableReason = undefined;
  try {
    return await finalizeLiveCodex(state, {
      connection,
      threadId: opened.threadId,
      isResumed: opened.isResumed,
      lastSyncedUuid: mapped?.lastSyncedUuid,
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

async function codexRosterFrom(connection: CodexConnection): Promise<CodexRoster> {
  const listed = await connection.request("model/list", {});
  if (listed.kind === "result") {
    return codexRosterOf(listed.result);
  }
  return { models: [], contextWindow: CODEX_DEFAULT_CONTEXT_WINDOW, current: undefined };
}

export { ensureLiveCodex, settleCodexRestart };
