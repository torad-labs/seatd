import type { AcpAnswer, JsonRecord, ParsedMcpServers } from "./acp.types.ts";
import { holdDrain } from "./acp-action-drain.service.ts";
import { desktopPromptOf } from "./acp-brief.policy.ts";
import { initializedResponse } from "./acp-control-frames.policy.ts";
import { settleElicitationResponse } from "./acp-elicitation.service.ts";
import { sessionStateChangedFrame } from "./acp-frames.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import {
  parseInitializeMcpRequest,
  sessionCardServerNamesOf,
  withLaunchMcpConfigs,
} from "./acp-mcp.policy.ts";
import {
  enqueueMcpMutation,
  handleMcpReconnectControl,
  handleSetMcpServersControl,
  pruneRemovedManifests,
} from "./acp-mcp-refresh.service.ts";
import { refreshMcpOnResume } from "./acp-mcp-resume.service.ts";
import { appliedListOf } from "./acp-mcp-status.policy.ts";
import { writeMcpStatus } from "./acp-mcp-status.service.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { answersNow } from "./acp-queued-controls.policy.ts";
import { settleMcpResponse } from "./acp-session-bridge.service.ts";
import { handleDesktopCommand } from "./acp-session-commands.service.ts";
import { configureSession } from "./acp-session-configuration.service.ts";
import { writeContextUsage } from "./acp-session-context.service.ts";
import { detachDeadAcpSession } from "./acp-session-detach.service.ts";
import { handleImmediateControl } from "./acp-session-immediate.service.ts";
import { slashCommandsOf } from "./acp-session-live.service.ts";
import { type AcpSessionState, storeManifests, trackImmediate } from "./acp-session-mcp.service.ts";
import { settleToolPermission } from "./acp-session-settle.service.ts";
import { steerQueuedUser } from "./acp-turn-steer.service.ts";

/**
 * Controls a native session applies at once, mid-turn included, from its next model call: `agy` takes model, effort,
 * and MCP server refreshes (`session/resume`) during a turn too, and an `agy` turn can stay open for many minutes.
 */
const MID_TURN_CONTROLS: ReadonlySet<string> = new Set([
  "set_model",
  "apply_flag_settings",
  "get_settings",
  "mcp_set_servers",
  "set_mcp_servers",
  "mcp_reconnect",
]);

function persistParsedMcp(state: AcpSessionState, parsed: ParsedMcpServers): void {
  pruneRemovedManifests(state, parsed.sdkNames);
  storeManifests(state, parsed.manifests);
  state.appliedMcp = appliedListOf(parsed, state.deps.mcpShare);
  state.lastParsedMcp = parsed;
}

async function refreshMcpForReinitialize(
  state: AcpSessionState,
  parsed: ParsedMcpServers,
): Promise<{ readonly live: LiveSession | undefined; readonly hasAppliedMcp: boolean }> {
  const outcome: AcpAnswer["kind"] = await enqueueMcpMutation(state, async (): Promise<AcpAnswer["kind"]> => {
    const currentLive = state.live;
    if (currentLive === undefined) {
      persistParsedMcp(state, parsed);
      return "ended";
    }
    const refreshed = await refreshMcpOnResume(state, currentLive, parsed);
    if (refreshed === "result") {
      pruneRemovedManifests(state, parsed.sdkNames);
      state.appliedMcp = appliedListOf(parsed, state.deps.mcpShare);
      state.lastParsedMcp = parsed;
      currentLive.drawer.setMcpServerNames(sessionCardServerNamesOf(parsed, state.ownMcpServers));
    } else if (refreshed === "ended") {
      detachDeadAcpSession(state, currentLive.connection);
      persistParsedMcp(state, parsed);
    }
    return refreshed;
  });
  if (state.isClosed) {
    return { live: undefined, hasAppliedMcp: false };
  }
  if (outcome === "ended") {
    const revived = await state.ensureLive(parsed);
    return { live: revived, hasAppliedMcp: revived !== undefined && state.appliedMcp.length > 0 };
  }
  return { live: state.live, hasAppliedMcp: outcome === "result" && state.appliedMcp.length > 0 };
}

async function handleInitializeControl(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const parsed = withLaunchMcpConfigs(
    parseInitializeMcpRequest(request),
    state.deps.launch.mcpConfigs,
    state.ownMcpServers,
  );
  // Desktop's own system prompt, whole, for the brief; an `initialize` that carries none leaves the one before.
  state.desktopPrompt = desktopPromptOf(request) ?? state.desktopPrompt;
  const wasLiveOrOpening = state.live !== undefined || state.liveOpening !== undefined;
  let live = await state.ensureLive(parsed);
  let hasAppliedMcp = live !== undefined && state.appliedMcp.length > 0;
  const hadServers = state.appliedMcp.length > 0 || state.lastParsedMcp.allNames.length > 0;
  if (wasLiveOrOpening && live !== undefined && (parsed.allNames.length > 0 || hadServers)) {
    ({ live, hasAppliedMcp } = await refreshMcpForReinitialize(state, parsed));
  }
  if (state.isClosed) {
    return;
  }
  state.deps.writeLine(
    initializedResponse(requestId, {
      commands: slashCommandsOf(state),
      roster: live?.roster,
      prefix: state.deps.prefix,
      hasAppliedMcp,
      version: state.deps.launch.version,
      permissionMode: state.permissionMode,
      pid: state.deps.pid,
    }),
  );
}

function handleControlResponse(state: AcpSessionState, line: JsonRecord): void {
  const response = recordField(line, "response");
  const requestId = stringField(response, "request_id");
  if (response === undefined || requestId === undefined) {
    return;
  }
  const permission = state.pendingPermissions.get(requestId);
  if (permission === undefined) {
    settleMcpResponse(state, requestId, response);
    return;
  }
  state.pendingPermissions.delete(requestId);
  if (permission.kind === "elicitation") {
    settleElicitationResponse(state, permission, response);
  } else {
    settleToolPermission(state, permission, response);
  }
  if (state.live !== undefined && state.pendingPermissions.size === 0) {
    state.deps.writeLine(
      sessionStateChangedFrame({ sessionId: state.live.sessionId, uuid: () => state.deps.uuid() }, "running"),
    );
    steerQueuedUser(state);
    state.wakeup?.onTurnReadyToEnd();
  }
}

/**
 * A Desktop `control_request`, in the order it is decided: answered at once when its answer depends on nothing a turn
 * changes (`handleImmediateControl`, then any request `answersNow` names), applied at once when `agy` takes it mid-turn,
 * held for the launcher's drain, or queued in its turn (`acp-queued-controls.policy.ts`).
 */
function dispatchControlRequest(state: AcpSessionState, line: JsonRecord, sealInbox: () => void): void {
  const requestId = stringField(line, "request_id");
  const request = recordField(line, "request");
  if (requestId === undefined || request === undefined || handleImmediateControl(state, requestId, request)) {
    return;
  }
  const subtype = stringField(request, "subtype");
  if (state.live !== undefined && MID_TURN_CONTROLS.has(subtype ?? "")) {
    trackImmediate(state, handleQueuedControl(state, requestId, request), { requestId });
    return;
  }
  const isDrain = holdDrain(state, requestId, request, {
    canInterrupt: () =>
      state.isTurnRunning &&
      state.queuedActions.length === 0 &&
      state.steer.unshown.length === 0 &&
      state.steer.activePrompt?.previous === undefined,
    sealInbox,
  });
  if (isDrain) {
    state.kickActions();
    return;
  }
  if (answersNow(subtype)) {
    trackImmediate(state, handleDesktopCommand(state, requestId, request), { requestId });
    return;
  }
  state.queuedActions.push({ kind: "control", requestId, request });
  state.kickActions();
}

async function handleQueuedControl(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const subtype = stringField(request, "subtype");
  if (subtype === "initialize") {
    await handleInitializeControl(state, requestId, request);
  } else if (subtype === "get_settings" || subtype === "set_model" || subtype === "apply_flag_settings") {
    await configureSession(state, requestId, request);
  } else if (subtype === "mcp_set_servers" || subtype === "set_mcp_servers") {
    await handleSetMcpServersControl(state, requestId, request);
  } else if (subtype === "mcp_reconnect") {
    await handleMcpReconnectControl(state, requestId, request);
  } else if (subtype === "mcp_status") {
    await writeMcpStatus(state, requestId);
  } else if (subtype === "get_context_usage") {
    await writeContextUsage(state, requestId, request);
  } else {
    await handleDesktopCommand(state, requestId, request);
  }
}

export { dispatchControlRequest, handleControlResponse, handleQueuedControl };
