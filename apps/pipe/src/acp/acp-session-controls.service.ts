import type { AcpAnswer, JsonRecord, ParsedMcpServers } from "./acp.types.ts";
import { holdDrain } from "./acp-action-drain.service.ts";
import { desktopPromptOf } from "./acp-brief.policy.ts";
import { initializedResponse } from "./acp-control-frames.policy.ts";
import { brokenLineReplyOf, unservedReplyOf } from "./acp-desktop-commands.policy.ts";
import { settleElicitationResponse } from "./acp-elicitation.service.ts";
import { namingEvery, readerOf } from "./acp-every-name.policy.ts";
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
import { isQueued, isServedOn, type QueuedRequest, requestNameOf } from "./acp-request-decisions.policy.ts";
import { isHeldWhileServed, serveQueuedControl } from "./acp-served-change.service.ts";
import { settleMcpResponse } from "./acp-session-bridge.service.ts";
import { renameSession } from "./acp-session-commands.service.ts";
import { configureSession } from "./acp-session-configuration.service.ts";
import { writeContextUsage } from "./acp-session-context.service.ts";
import { detachDeadAcpSession } from "./acp-session-detach.service.ts";
import { type Asked, serveAtOnce } from "./acp-session-immediate.service.ts";
import { slashCommandsOf } from "./acp-session-live.service.ts";
import {
  type AcpSessionState,
  type QueuedControlAction,
  queuedControlOf,
  storeManifests,
  trackImmediate,
} from "./acp-session-mcp.service.ts";
import { settleToolPermission } from "./acp-session-settle.service.ts";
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

type FromQueue = (state: AcpSessionState, asked: Asked) => Promise<void>;

/** How each request the table serves from the queue is served, there or at once when its route allows. */
const FROM_QUEUE = readerOf<QueuedRequest, FromQueue>(
  namingEvery<QueuedRequest, FromQueue>()([
    [
      "initialize",
      (state: AcpSessionState, { requestId, request }: Asked): Promise<void> =>
        handleInitializeControl(state, requestId, request),
    ],
    [
      "rename_session",
      (state: AcpSessionState, { requestId, request }: Asked): Promise<void> =>
        renameSession(state, requestId, request),
    ],
    [
      "get_context_usage",
      (state: AcpSessionState, { requestId, request }: Asked): Promise<void> =>
        writeContextUsage(state, requestId, request),
    ],
    [
      "mcp_status",
      (state: AcpSessionState, { requestId }: Asked): Promise<void> => writeMcpStatus(state, requestId),
    ],
    [
      "set_model",
      (state: AcpSessionState, { requestId, request }: Asked): Promise<void> =>
        configureSession(state, requestId, request),
    ],
    [
      "apply_flag_settings",
      (state: AcpSessionState, { requestId, request }: Asked): Promise<void> =>
        configureSession(state, requestId, request),
    ],
    [
      "get_settings",
      (state: AcpSessionState, { requestId, request }: Asked): Promise<void> =>
        configureSession(state, requestId, request),
    ],
    [
      "mcp_set_servers",
      (state: AcpSessionState, { requestId, request }: Asked): Promise<void> =>
        handleSetMcpServersControl(state, requestId, request),
    ],
    [
      "mcp_reconnect",
      (state: AcpSessionState, { requestId, request }: Asked): Promise<void> =>
        handleMcpReconnectControl(state, requestId, request),
    ],
  ]),
);

/**
 * Whether a request served from the queue is served at once instead: one `agy` applies from its next model call while
 * it is open, mid-turn included, and a read of the session once `initialize` was answered.
 */
function canServeNow(state: AcpSessionState, name: QueuedRequest): boolean {
  if (isServedOn(name, "with-agy")) {
    return state.live !== undefined;
  }
  if (isServedOn(name, "once-initialized")) {
    return state.live !== undefined || state.hasEmittedSystemInit || state.unusableReason !== undefined;
  }
  return false;
}

function holdForDrain(state: AcpSessionState, asked: Asked, sealInbox: () => void): void {
  holdDrain(state, asked.requestId, asked.request, {
    canInterrupt: () =>
      state.isTurnRunning &&
      state.queuedActions.length === 0 &&
      state.steer.unshown.length === 0 &&
      state.steer.activePrompt?.previous === undefined,
    sealInbox,
  });
  state.kickActions();
}

/**
 * A Desktop `control_request`, as the decision table says (`acp-request-decisions.policy.ts`): refused or answered
 * done at once when the table does not serve it, served at once, held for the launcher's drain, or served from the
 * queue in its turn. A line naming no request Desktop sends is broken input, refused at once and never queued.
 */
function dispatchControlRequest(state: AcpSessionState, line: JsonRecord, sealInbox: () => void): void {
  const requestId = stringField(line, "request_id");
  const request = recordField(line, "request");
  if (requestId === undefined || request === undefined) {
    return;
  }
  const name = requestNameOf(request);
  if (name === undefined) {
    state.deps.writeLine(brokenLineReplyOf(requestId, stringField(request, "subtype")));
    return;
  }
  const asked: Asked = { requestId, request };
  if (isServedOn(name, "at-once")) {
    serveAtOnce(state, name, asked);
  } else if (isServedOn(name, "drain")) {
    holdForDrain(state, asked, sealInbox);
  } else if (isQueued(name)) {
    serveQueued(state, name, asked);
  } else {
    state.deps.writeLine(unservedReplyOf(requestId, name));
  }
}

/**
 * Where `asked` waits in the queue: at its end, or, sent again under the id of one still waiting, right behind that one,
 * as the same request, so it is served with it and holds nothing the first one's answer frees.
 */
function queuedPlaceOf(state: AcpSessionState, asked: Asked): number {
  const sent = JSON.stringify(asked.request);
  const first = state.queuedActions.findLastIndex(
    (action) =>
      action.kind === "control" &&
      action.requestId === asked.requestId &&
      JSON.stringify(action.request) === sent,
  );
  if (first < 0) {
    return state.queuedActions.length;
  }
  return first + 1;
}

/** Serves a request the table serves from the queue: at once when its route allows, else in its turn. */
function serveQueued(state: AcpSessionState, name: QueuedRequest, asked: Asked): void {
  const action = queuedControlOf(state, asked.requestId, asked.request);
  if (!canServeNow(state, name) || isHeldWhileServed(action)) {
    state.queuedActions.splice(queuedPlaceOf(state, asked), 0, action);
  }
  if (!canServeNow(state, name)) {
    state.kickActions();
    return;
  }
  const serve = (): Promise<void> => FROM_QUEUE(name)(state, asked);
  trackImmediate(state, serveQueuedControl(state, action, serve), asked);
}

/** Serves a request the queue reached; only requests the table serves from the queue are queued by name. */
async function handleQueuedControl(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const name = requestNameOf(request);
  if (name === undefined || !isQueued(name)) {
    state.deps.writeLine(brokenLineReplyOf(requestId, stringField(request, "subtype")));
    return;
  }
  await FROM_QUEUE(name)(state, { requestId, request });
}

/**
 * Serves `action`, queued while its route could not serve it (a change made while `agy` opened), once the route can:
 * the same handler, answered the same way, as a request that came now. False while it must still wait its turn.
 */
function serveReadyControl(state: AcpSessionState, action: QueuedControlAction): boolean {
  const name = requestNameOf(action.request);
  if (name === undefined || !isQueued(name) || !canServeNow(state, name)) {
    return false;
  }
  const asked: Asked = { requestId: action.requestId, request: action.request };
  const serve = (): Promise<void> => FROM_QUEUE(name)(state, asked);
  trackImmediate(state, serveQueuedControl(state, action, serve), asked);
  return true;
}

export { dispatchControlRequest, handleControlResponse, handleQueuedControl, serveReadyControl };
