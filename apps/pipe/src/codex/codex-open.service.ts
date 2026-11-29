import type { AcpConnection, AgyRoster, JsonRecord, ParsedMcpServers } from "../acp/acp.types.ts";
import { bridgeClientInfoOf } from "../acp/acp-client-info.policy.ts";
import { systemInitFrame } from "../acp/acp-frames.policy.ts";
import { gatewayModelsNoteForServer } from "../acp/acp-gateway-models.policy.ts";
import { handoffPromptOf } from "../acp/acp-handoff.policy.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import { acpMcpServersOf } from "../acp/acp-mcp.policy.ts";
import type { AppliedMcpServer } from "../acp/acp-mcp-status.types.ts";
import { lastUuidOfTranscript } from "../acp/acp-transcript.policy.ts";
import { createTurnDrawer } from "../acp/acp-turn.service.ts";
import type { CodexState, LiveCodex } from "./codex.types.ts";
import { drainCodexIncoming, forwardSdkToDesktop } from "./codex-events.service.ts";
import {
  CODEX_DEFAULT_CONTEXT_WINDOW,
  codexRosterOf,
  desktopCodexModelOf,
  upstreamCodexModelOf,
} from "./codex-protocol.policy.ts";

/*
 * Codex `app-server` startup and thread opening/resuming for `seatd-pipe --codex`.
 */

const BYPASS_MODE = "bypassPermissions";

function approvalPolicyOf(permissionMode: string): "never" | "on-request" {
  if (permissionMode === BYPASS_MODE) {
    return "never";
  }
  return "on-request";
}

function sandboxModeOf(permissionMode: string): "danger-full-access" | "workspace-write" {
  if (permissionMode === BYPASS_MODE) {
    return "danger-full-access";
  }
  return "workspace-write";
}

async function openCodexThread(
  state: CodexState,
  connection: AcpConnection,
  options: { readonly model: string | undefined; readonly resumeThreadId: string | undefined },
): Promise<{
  readonly threadId: string | undefined;
  readonly isResumed: boolean;
  readonly error: string | undefined;
}> {
  const common: JsonRecord = {
    cwd: state.deps.cwd,
    model: options.model,
    approvalPolicy: approvalPolicyOf(state.permissionMode),
    sandbox: sandboxModeOf(state.permissionMode),
    ...(state.pendingGuidance !== undefined && { developerInstructions: state.pendingGuidance }),
  };
  if (options.resumeThreadId !== undefined) {
    const resumed = await connection.request("thread/resume", {
      ...common,
      threadId: options.resumeThreadId,
    });
    if (resumed.kind === "result") {
      const id = stringField(recordField(resumed.result, "thread"), "id") ?? options.resumeThreadId;
      return { threadId: id, isResumed: true, error: undefined };
    }
  }
  const started = await connection.request("thread/start", common);
  if (started.kind !== "result") {
    let reason = "codex failed to start thread";
    if (started.kind === "refused") {
      reason = started.message;
    }
    return { threadId: undefined, isResumed: false, error: reason };
  }
  return {
    threadId: stringField(recordField(started.result, "thread"), "id"),
    isResumed: false,
    error: undefined,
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

async function finalizeLiveCodex(
  state: CodexState,
  options: {
    readonly connection: AcpConnection;
    readonly threadId: string;
    readonly isResumed: boolean;
    readonly lastSyncedUuid: string | null | undefined;
    readonly roster: AgyRoster;
    readonly appliedMcp: readonly AppliedMcpServer[];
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
  await sessionRecord.write({ isBusy: false, sessionId });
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
  for (const [name, manifest] of effectiveMcp.manifests.entries()) {
    state.sdkManifests.set(name, manifest);
  }
  if (effectiveMcp.sdkNames.length > 0 && state.bridge === undefined) {
    state.bridge = await state.deps.startSdkBridge({
      forward: (serverName: string, message: JsonRecord) => forwardSdkToDesktop(state, serverName, message),
      manifestOf: (serverName: string) => state.sdkManifests.get(serverName),
      extraInstructionsOf: (serverName: string) =>
        gatewayModelsNoteForServer(serverName, state.gatewayModelsNote),
    });
  }
  return effectiveMcp;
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
  const upstreamModel = upstreamCodexModelOf(state.deps.launch.model, roster, state.deps.prefix);
  if (state.deps.launch.model === undefined && upstreamModel !== undefined) {
    state.currentModel = desktopCodexModelOf(upstreamModel, state.deps.prefix);
  }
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
  state.lastParsedMcp = effectiveMcp;
  return await finalizeLiveCodex(state, {
    connection,
    threadId: opened.threadId,
    isResumed: opened.isResumed,
    lastSyncedUuid: mapped?.lastSyncedUuid,
    roster,
    appliedMcp: effectiveMcp.allNames.map((name) => ({ name, status: "connected" })),
  });
}

async function codexRosterFrom(connection: AcpConnection): Promise<AgyRoster> {
  const listed = await connection.request("model/list", {});
  if (listed.kind === "result") {
    return codexRosterOf(listed.result);
  }
  return { models: [], contextWindow: CODEX_DEFAULT_CONTEXT_WINDOW, current: undefined };
}

export { approvalPolicyOf, ensureLiveCodex };
