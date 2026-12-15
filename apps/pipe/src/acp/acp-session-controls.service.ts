import type { AcpAnswer, JsonRecord, ParsedMcpServers } from "./acp.types.ts";
import { upstreamModelOf } from "./acp-args.policy.ts";
import { desktopPromptOf } from "./acp-brief.policy.ts";
import { permissionOutcomeOf, pickPermissionOption, unusableReasonOf } from "./acp-control.policy.ts";
import { controlError, controlOk, initializedResponse } from "./acp-control-frames.policy.ts";
import { unsupportedReplyOf } from "./acp-desktop-commands.policy.ts";
import { settleElicitationResponse } from "./acp-elicitation.service.ts";
import { sessionStateChangedFrame } from "./acp-frames.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { launchRuleChange } from "./acp-launch-rules.policy.ts";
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
import { settleMcpResponse } from "./acp-session-bridge.service.ts";
import { handleDesktopCommand } from "./acp-session-commands.service.ts";
import { writeContextUsage } from "./acp-session-context.service.ts";
import { detachDeadAcpSession } from "./acp-session-detach.service.ts";
import { slashCommandsOf } from "./acp-session-live.service.ts";
import { type AcpSessionState, storeManifests } from "./acp-session-mcp.service.ts";
import type { PendingPermission } from "./acp-session-state.types.ts";
import { permissionDecision } from "./acp-start-session-approval.service.ts";
import { steerQueuedUser } from "./acp-turn-steer.service.ts";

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

async function reviveAfterEndedControl(
  state: AcpSessionState,
  requestId: string,
  onRevived?: (live: LiveSession) => void,
): Promise<void> {
  const revived = await state.ensureLive(state.lastParsedMcp);
  if (state.isClosed) {
    return;
  }
  if (revived === undefined) {
    state.deps.writeLine(controlError(requestId, state.unusableReason ?? "agy is unavailable"));
    return;
  }
  onRevived?.(revived);
  state.deps.writeLine(controlOk(requestId));
}

async function handleSetModelControl(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const model = stringField(request, "model");
  if (model === undefined || model.length === 0) {
    state.deps.writeLine(controlOk(requestId));
    return;
  }
  if (!model.startsWith(state.deps.prefix)) {
    state.deps.writeLine(controlError(requestId, `model ${model} is not served by this ACP session`));
    return;
  }
  const { live } = state;
  if (live === undefined) {
    state.currentModel = model;
    state.deps.writeLine(controlOk(requestId));
    return;
  }
  const upstream = upstreamModelOf(model, live.roster, state.deps.prefix);
  const answer = await live.connection.request("session/set_config_option", {
    sessionId: live.acpSessionId,
    configId: "model",
    value: upstream,
  });
  if (answer.kind === "result") {
    state.currentModel = model;
    live.drawer.setModel(model);
    if (!state.isClosed) {
      state.deps.writeLine(controlOk(requestId));
    }
    return;
  }
  if (answer.kind === "ended") {
    detachDeadAcpSession(state, live.connection);
    state.currentModel = model;
    await reviveAfterEndedControl(state, requestId, (revived): void => {
      state.currentModel = model;
      revived.drawer.setModel(model);
    });
    return;
  }
  if (!state.isClosed) {
    state.deps.writeLine(controlError(requestId, unusableReasonOf(answer, live.connection.lastWords())));
  }
}

async function handleApplyFlagSettings(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const settings = recordField(request, "settings");
  // A single reply covers the whole write. Don't apply effort while rejecting its permissions.
  if (settings?.permissions !== undefined) {
    const change = launchRuleChange(settings);
    if (change !== undefined) {
      state.launchRules = { shouldAsk: false, isDenied: false, ...state.launchRules, ...change };
      state.approvedSessionPlaces.clear();
      state.deps.writeLine(controlOk(requestId));
      return;
    }
    state.deps.writeLine(unsupportedReplyOf(requestId, "Unsupported permissions; no settings changed."));
    return;
  }
  const effort = stringField(settings, "effortLevel");
  const { live } = state;
  if (effort === undefined) {
    state.deps.writeLine(controlOk(requestId));
    return;
  }
  if (live === undefined) {
    state.currentEffort = effort;
    state.deps.writeLine(controlOk(requestId));
    return;
  }
  const answer = await live.connection.request("session/set_config_option", {
    sessionId: live.acpSessionId,
    configId: "thought_level",
    value: effort,
  });
  if (answer.kind === "ended") {
    detachDeadAcpSession(state, live.connection);
    state.currentEffort = effort;
    await reviveAfterEndedControl(state, requestId);
    return;
  }
  if (answer.kind !== "result") {
    if (!state.isClosed) {
      state.deps.writeLine(controlError(requestId, unusableReasonOf(answer, live.connection.lastWords())));
    }
    return;
  }
  state.currentEffort = effort;
  if (!state.isClosed) {
    state.deps.writeLine(controlOk(requestId));
  }
}

function settleToolPermission(
  state: AcpSessionState,
  pending: Exclude<PendingPermission, { readonly kind: "elicitation" }>,
  response: JsonRecord,
): void {
  const decision = permissionDecision(response, pending);
  if (pending.kind === "place" || pending.kind === "change") {
    pending.resolve(decision);
    return;
  }
  let choice: "allow" | "reject" = "reject";
  if (decision === true && !(pending.placeKey !== undefined && state.launchRules?.isDenied === true)) {
    choice = "allow";
  }
  const picked = pickPermissionOption(pending.options, choice);
  if (state.isTurnRunning && choice === "allow" && picked !== undefined && pending.placeKey !== undefined) {
    state.approvedSessionPlaces.add(pending.placeKey);
  }
  state.live?.connection.respond(pending.agyRequestId, permissionOutcomeOf(picked));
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

async function handleQueuedControl(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const subtype = stringField(request, "subtype");
  if (subtype === "initialize") {
    await handleInitializeControl(state, requestId, request);
  } else if (subtype === "set_model") {
    await handleSetModelControl(state, requestId, request);
  } else if (subtype === "mcp_set_servers" || subtype === "set_mcp_servers") {
    await handleSetMcpServersControl(state, requestId, request);
  } else if (subtype === "mcp_reconnect") {
    await handleMcpReconnectControl(state, requestId, request);
  } else if (subtype === "mcp_status") {
    await writeMcpStatus(state, requestId);
  } else if (subtype === "get_context_usage") {
    await writeContextUsage(state, requestId, request);
  } else if (subtype === "apply_flag_settings") {
    await handleApplyFlagSettings(state, requestId, request);
  } else {
    await handleDesktopCommand(state, requestId, request);
  }
}

export { handleControlResponse, handleQueuedControl };
