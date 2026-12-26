import type { JsonRecord, ParsedMcpServers } from "./acp.types.ts";
import { holdDrain } from "./acp-action-drain.service.ts";
import { desktopPromptOf } from "./acp-brief.policy.ts";
import { answerCard } from "./acp-card-settle.service.ts";
import { initializedResponse } from "./acp-control-frames.policy.ts";
import { settleHookCall } from "./acp-desktop-check.service.ts";
import { brokenLineReplyOf, unservedReplyOf } from "./acp-desktop-commands.policy.ts";
import { preToolHooksOf } from "./acp-desktop-hooks.policy.ts";
import { namingEvery, readerOf } from "./acp-every-name.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import {
  leftOutServerLines,
  parseInitializeMcpRequest,
  sessionCardServerNamesOf,
  withLaunchMcpConfigs,
} from "./acp-mcp.policy.ts";
import {
  enqueueMcpMutation,
  handleMcpReconnectControl,
  handleMcpToggleControl,
  handleSetMcpServersControl,
  pruneRemovedManifests,
} from "./acp-mcp-refresh.service.ts";
import { refreshMcpServers } from "./acp-mcp-register.service.ts";
import { writeAppResource } from "./acp-mcp-resource.service.ts";
import { appliedListOf } from "./acp-mcp-status.policy.ts";
import { writeMcpStatus } from "./acp-mcp-status.service.ts";
import {
  DECLARED_FEATURE_NAMES,
  isQueued,
  isServedOn,
  isServedWhileAgyOpen,
  type QueuedRequest,
  requestNameOf,
} from "./acp-request-decisions.policy.ts";
import { admitToQueue } from "./acp-scheduler.service.ts";
import { isHeldWhileServed, serveQueuedControl } from "./acp-served-change.service.ts";
import { settleMcpResponse } from "./acp-session-bridge.service.ts";
import { renameSession } from "./acp-session-commands.service.ts";
import { configureSession } from "./acp-session-configuration.service.ts";
import { writeContextUsage } from "./acp-session-context.service.ts";
import { addDirectory, moveSession } from "./acp-session-folders.service.ts";
import { type Asked, serveAtOnce } from "./acp-session-immediate.service.ts";
import { slashCommandsOf } from "./acp-session-live.service.ts";
import {
  type AcpSessionState,
  type QueuedControlAction,
  queuedControlOf,
  storeManifests,
  trackImmediate,
} from "./acp-session-mcp.service.ts";
import { noteControlRequest } from "./acp-session-pending-controls.service.ts";

function persistParsedMcp(state: AcpSessionState, parsed: ParsedMcpServers): void {
  pruneRemovedManifests(state, parsed.sdkNames);
  storeManifests(state, parsed.manifests);
  state.appliedMcp = appliedListOf(parsed, state.mcpShare);
  state.lastParsedMcp = parsed;
}

/** Gives the running `agy` the servers of a repeated `initialize`; with none running, they are the next open's. */
async function refreshMcpForReinitialize(state: AcpSessionState, parsed: ParsedMcpServers): Promise<void> {
  await enqueueMcpMutation(state, async (): Promise<void> => {
    const { live } = state;
    if (live === undefined) {
      persistParsedMcp(state, parsed);
      return;
    }
    await refreshMcpServers(state, live, parsed);
    pruneRemovedManifests(state, parsed.sdkNames);
    state.appliedMcp = appliedListOf(parsed, state.mcpShare);
    state.lastParsedMcp = parsed;
    live.drawer.setMcpServerNames(sessionCardServerNamesOf(parsed, state.ownMcpServers));
  });
}

async function handleInitializeControl(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  state.desktopHooks = preToolHooksOf(request, state.deps.log);
  const requested = parseInitializeMcpRequest(request);
  // An `initialize` answer has no place for these, as an `mcp_set_servers` answer does.
  for (const line of leftOutServerLines("Desktop", requested)) {
    state.deps.log(line);
  }
  const parsed = withLaunchMcpConfigs(requested, state.deps.launch.mcpConfigs, state.ownMcpServers);
  // Desktop's own system prompt, whole, for the brief; an `initialize` that carries none leaves the one before.
  state.desktopPrompt = desktopPromptOf(request) ?? state.desktopPrompt;
  const wasLiveOrOpening = state.live !== undefined || state.liveOpening !== undefined;
  let live = await state.ensureLive(parsed);
  let hasAppliedMcp = live !== undefined && state.appliedMcp.length > 0;
  const hadServers = state.appliedMcp.length > 0 || state.lastParsedMcp.allNames.length > 0;
  if (wasLiveOrOpening && live !== undefined && (parsed.allNames.length > 0 || hadServers)) {
    await refreshMcpForReinitialize(state, parsed);
    if (state.isClosed) {
      return;
    }
    live = await state.ensureLive(parsed);
    hasAppliedMcp = live !== undefined && state.appliedMcp.length > 0;
  }
  if (state.isClosed) {
    return;
  }
  state.deps.writeLine(
    initializedResponse(requestId, {
      commands: slashCommandsOf(state),
      capabilities: DECLARED_FEATURE_NAMES,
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
  if (!(answerCard(state, requestId, response) || settleHookCall(state, requestId, response))) {
    settleMcpResponse(state, requestId, response);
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
    ["mcp_read_resource", writeAppResource],
    ["mcp_status", writeMcpStatus],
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
      "list_permission_rules",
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
    ["mcp_toggle", handleMcpToggleControl],
    ["add_directory", addDirectory],
    ["set_cwd", moveSession],
  ]),
);

/**
 * Whether a request served from the queue is served at once instead: while `agy` is open, mid-turn included, one its
 * route serves then (`isServedWhileAgyOpen`, which Send now reads too); before, a read once `initialize` was answered.
 */
function canServeNow(state: AcpSessionState, name: QueuedRequest): boolean {
  if (state.live !== undefined) {
    return isServedWhileAgyOpen(name);
  }
  return (
    isServedOn(name, "once-initialized") && (state.hasEmittedSystemInit || state.unusableReason !== undefined)
  );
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
  noteControlRequest(state, requestId);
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

/** A resend waits right behind the last matching request still queued, never behind intervening messages. */
function queuedMatchOf(state: AcpSessionState, asked: QueuedControlAction): number {
  return state.queuedActions.findLastIndex(
    (action) => action.kind === "control" && action.repeatKey === asked.repeatKey,
  );
}

/** Serves a request the table serves from the queue: at once when its route allows, else in its turn. */
function serveQueued(state: AcpSessionState, name: QueuedRequest, asked: Asked): void {
  let action = queuedControlOf(state, asked.requestId, asked.request);
  let match = queuedMatchOf(state, action);
  const prior = state.queuedActions[match];
  if (
    prior?.kind === "control" &&
    prior.serving === undefined &&
    isHeldWhileServed(prior) &&
    serveReadyControl(state, prior)
  ) {
    // The earlier change is now being served and may already have left the queue.
    action = queuedControlOf(state, asked.requestId, asked.request);
    match = queuedMatchOf(state, action);
  }
  if (!canServeNow(state, name) || isHeldWhileServed(action)) {
    let at = state.queuedActions.length;
    if (match >= 0) {
      at = match + 1;
    }
    admitToQueue(state, action, { at });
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
