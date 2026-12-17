import type {
  AcpConnection,
  AgyRoster,
  JsonRecord,
  ParsedMcpServers,
  TranscriptStore,
} from "../acp/acp.types.ts";
import { bridgeClientInfoOf } from "../acp/acp-client-info.policy.ts";
import { systemInitFrame } from "../acp/acp-frames.policy.ts";
import { gatewayModelsNoteForServer } from "../acp/acp-gateway-models.policy.ts";
import { handoffPromptOf } from "../acp/acp-handoff.policy.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import { acpMcpServersOf } from "../acp/acp-mcp.policy.ts";
import type { AppliedMcpServer } from "../acp/acp-mcp-status.types.ts";
import { appendUserSessionTitle, lastUserSessionTitle } from "../acp/acp-session-title.service.ts";
import { lastUuidOfTranscript } from "../acp/acp-transcript.policy.ts";
import { createTurnDrawer } from "../acp/acp-turn.service.ts";
import type { CodexState, LiveCodex } from "./codex.types.ts";
import { forwardSdkToDesktop } from "./codex-events.service.ts";
import { drainCodexIncoming } from "./codex-incoming.service.ts";
import { codexBridgeReshapeOf } from "./codex-mcp-reshape.policy.ts";
import { approvalPolicyOf, type CodexSandboxMode, sandboxModeOf } from "./codex-permission.policy.ts";
import {
  CODEX_DEFAULT_CONTEXT_WINDOW,
  codexRosterOf,
  desktopCodexModelOf,
  upstreamCodexModelOf,
} from "./codex-protocol.policy.ts";

/*
 * Codex `app-server` startup and thread opening/resuming for `seatd-pipe --codex`.
 */

async function openCodexThread(
  state: CodexState,
  connection: AcpConnection,
  options: { readonly model: string | undefined; readonly resumeThreadId: string | undefined },
): Promise<{
  readonly threadId: string | undefined;
  readonly isResumed: boolean;
  readonly error: string | undefined;
  readonly sandbox: CodexSandboxMode;
}> {
  const sandbox = sandboxModeOf(state.permissionMode);
  const common: JsonRecord = {
    cwd: state.deps.cwd,
    model: options.model,
    approvalPolicy: approvalPolicyOf(state.permissionMode),
    sandbox,
    ...(state.pendingGuidance !== undefined && { developerInstructions: state.pendingGuidance }),
  };
  if (options.resumeThreadId !== undefined) {
    const resumed = await connection.request("thread/resume", {
      ...common,
      threadId: options.resumeThreadId,
    });
    if (resumed.kind === "result") {
      const id = stringField(recordField(resumed.result, "thread"), "id") ?? options.resumeThreadId;
      return { threadId: id, isResumed: true, error: undefined, sandbox };
    }
  }
  const started = await connection.request("thread/start", common);
  if (started.kind !== "result") {
    let reason = "codex failed to start thread";
    if (started.kind === "refused") {
      reason = started.message;
    }
    return { threadId: undefined, isResumed: false, error: reason, sandbox };
  }
  return {
    threadId: stringField(recordField(started.result, "thread"), "id"),
    isResumed: false,
    error: undefined,
    sandbox,
  };
}

/** Codex still uses the transcript itself to carry any unshown peer turns; it has no separate ACP recovery. */
function codexHandoffOf(
  existing: string | undefined,
  options: {
    readonly resumeId: string | undefined;
    readonly isResumed: boolean;
    readonly lastSyncedUuid: string | null | undefined;
  },
): string | undefined {
  if (options.resumeId !== undefined && !options.isResumed) {
    return handoffPromptOf(existing, { shouldIncludeOwedPeerTurns: true });
  }
  if (options.isResumed && options.lastSyncedUuid !== undefined) {
    return handoffPromptOf(existing, { afterUuid: options.lastSyncedUuid, shouldIncludeOwedPeerTurns: true });
  }
  return undefined;
}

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
    readonly connection: AcpConnection;
    readonly threadId: string;
    readonly isResumed: boolean;
    readonly lastSyncedUuid: string | null | undefined;
    readonly roster: AgyRoster;
    readonly appliedMcp: readonly AppliedMcpServer[];
    readonly sandbox: CodexSandboxMode;
  },
): Promise<LiveCodex> {
  const resumeId = state.resumeSessionId ?? state.deps.launch.resume;
  const sessionId = resumeId ?? state.deps.launch.sessionId ?? options.threadId;
  const transcript = state.deps.openTranscript(sessionId);
  const existing = await transcript.readExisting();
  const lastUuid = lastUuidOfTranscript(existing);
  state.pendingHandoff = codexHandoffOf(existing, { ...options, resumeId }) ?? state.pendingHandoff;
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
  drawer.setParentUuid(lastUuid);
  const { sessionRecord } = state;
  await publishCodexRecord(state, { sessionId, transcript, existing });
  await state.deps.sessionMap?.write(sessionId, { agySessionId: options.threadId, lastSyncedUuid: lastUuid });
  state.appliedMcp = options.appliedMcp;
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
    sandbox: options.sandbox,
    unknownNoticesLogged: new Set(),
  };
  state.live = live;
  if (!state.hasEmittedSystemInit) {
    state.hasEmittedSystemInit = true;
    state.deps.writeLine(
      systemInitFrame(
        { sessionId, uuid: () => state.deps.uuid() },
        {
          cwd: state.deps.cwd,
          model: state.currentModel,
          permissionMode: state.permissionMode,
          commands: [],
          version: state.deps.launch.version,
          mcpServers: state.appliedMcp,
        },
      ),
    );
  }
  return live;
}

async function prepareCodexMcp(state: CodexState, parsedMcp: ParsedMcpServers): Promise<ParsedMcpServers> {
  let effectiveMcp = parsedMcp;
  if (effectiveMcp.allNames.length === 0 && state.lastParsedMcp.allNames.length > 0) {
    effectiveMcp = state.lastParsedMcp;
  }
  // Persist before spawning so a transient open failure never drops Desktop's MCP servers on retry.
  state.lastParsedMcp = effectiveMcp;
  for (const [name, manifest] of effectiveMcp.manifests.entries()) {
    state.sdkManifests.set(name, manifest);
  }
  if (effectiveMcp.sdkNames.length > 0 && state.bridge === undefined) {
    state.bridge = await state.deps.startSdkBridge({
      hostSessionId: state.deps.hostSessionId,
      forward: (serverName: string, message: JsonRecord) => forwardSdkToDesktop(state, serverName, message),
      manifestOf: (serverName: string) => state.sdkManifests.get(serverName),
      reshape: codexBridgeReshapeOf({
        manifestOf: (serverName: string) => state.sdkManifests.get(serverName),
        extraInstructionsOf: (serverName: string) =>
          gatewayModelsNoteForServer(serverName, state.gatewayModelsNote),
      }),
    });
  }
  return effectiveMcp;
}

function resolveCodexModel(state: CodexState, roster: AgyRoster): string | undefined {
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

function failOpen(state: CodexState, connection: AcpConnection, reason: string): undefined {
  state.unusableReason = reason;
  connection.close();
}

/**
 * Returns the live thread, starting `codex app-server` when there is none. A failed start is reported for this turn
 * and retried on the next, and it stops the child it started so no process or stream reader outlives the attempt.
 */
async function ensureLiveCodex(
  state: CodexState,
  parsedMcp: ParsedMcpServers,
): Promise<LiveCodex | undefined> {
  if (state.live !== undefined) {
    return state.live;
  }
  const effectiveMcp = await prepareCodexMcp(state, parsedMcp);
  const started = await state.deps.startCodex({
    launch: state.deps.launch,
    mcpServers: acpMcpServersOf(effectiveMcp, state.bridge),
  });
  if (started.connection === undefined) {
    state.unusableReason = started.reason;
    return undefined;
  }
  const { connection } = started;
  drainCodexIncoming(state, connection);
  const hello = await connection.request("initialize", {
    clientInfo: bridgeClientInfoOf({ hasTitle: true }),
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
      sandbox: opened.sandbox,
      appliedMcp: effectiveMcp.allNames.map((name) => ({ name, status: "connected" })),
    });
  } catch (error: unknown) {
    connection.close();
    throw error;
  }
}

async function codexRosterFrom(connection: AcpConnection): Promise<AgyRoster> {
  const listed = await connection.request("model/list", {});
  if (listed.kind === "result") {
    return codexRosterOf(listed.result);
  }
  return { models: [], contextWindow: CODEX_DEFAULT_CONTEXT_WINDOW, current: undefined };
}

export { ensureLiveCodex };
