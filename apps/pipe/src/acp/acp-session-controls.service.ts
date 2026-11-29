import type { JsonRecord } from "./acp.types.ts";
import { upstreamModelOf } from "./acp-args.policy.ts";
import { permissionOutcomeOf, pickPermissionOption, unusableReasonOf } from "./acp-control.policy.ts";
import { controlError, controlOk, initializedResponse } from "./acp-control-frames.policy.ts";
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
} from "./acp-mcp-refresh.service.ts";
import { appliedListOf } from "./acp-mcp-status.policy.ts";
import { writeMcpStatus } from "./acp-mcp-status.service.ts";
import { handleDesktopCommand } from "./acp-session-commands.service.ts";
import { writeContextUsage } from "./acp-session-context.service.ts";
import { slashCommandsOf } from "./acp-session-live.service.ts";
import { type AcpSessionState, refreshMcpOnResume, settleMcpResponse } from "./acp-session-mcp.service.ts";
import { steerQueuedUser } from "./acp-turn-steer.service.ts";

/*
 * Queued control-plane dispatch for `seatd-pipe --acp`: `initialize` (whose `appendSystemPrompt` is never given to
 * `agy`, doc 37 §10, decision 2), `set_model`, `mcp_status`, `mcp_set_servers`, `mcp_reconnect`, `get_context_usage`,
 * `apply_flag_settings`, and incoming `control_response`. Immediate controls live in
 * `acp-session-immediate.service.ts`.
 */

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
  const wasLive = state.live !== undefined;
  const live = await state.ensureLive(parsed);
  if (wasLive && live !== undefined && parsed.allNames.length > 0) {
    await enqueueMcpMutation(state, async (): Promise<void> => {
      if (await refreshMcpOnResume(state, live, parsed)) {
        state.appliedMcp = appliedListOf(parsed, state.deps.mcpShare);
        state.lastParsedMcp = parsed;
        live.drawer.setMcpServerNames(sessionCardServerNamesOf(parsed, state.ownMcpServers));
      }
    });
  }
  state.deps.writeLine(
    initializedResponse(requestId, {
      commands: slashCommandsOf(state),
      roster: live?.roster,
      prefix: state.deps.prefix,
      hasAppliedMcp: state.appliedMcp.length > 0,
      version: state.deps.launch.version,
      permissionMode: state.permissionMode,
      pid: state.deps.pid,
    }),
  );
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
    state.deps.writeLine(controlOk(requestId));
    return;
  }
  state.deps.writeLine(controlError(requestId, unusableReasonOf(answer, live.connection.lastWords())));
}

async function handleApplyFlagSettings(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const effort = stringField(recordField(request, "settings"), "effortLevel");
  const { live } = state;
  if (effort !== undefined && live !== undefined) {
    const answer = await live.connection.request("session/set_config_option", {
      sessionId: live.acpSessionId,
      configId: "thought_level",
      value: effort,
    });
    if (answer.kind !== "result") {
      state.deps.writeLine(controlError(requestId, unusableReasonOf(answer, live.connection.lastWords())));
      return;
    }
  }
  state.deps.writeLine(controlOk(requestId));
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
    const body = recordField(response, "response");
    const isAllowed =
      stringField(response, "subtype") === "success" && stringField(body, "behavior") === "allow";
    let kind: "allow" | "reject" = "reject";
    if (isAllowed) {
      kind = "allow";
    }
    state.live?.connection.respond(
      permission.agyRequestId,
      permissionOutcomeOf(pickPermissionOption(permission.options, kind)),
    );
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
