import type { JsonRecord, ToolCard } from "./acp.types.ts";
import { canUseToolRequest, controlCancelRequest } from "./acp-control-frames.policy.ts";
import { sessionStateChangedFrame } from "./acp-frames.policy.ts";
import { isJsonRecord, recordField } from "./acp-json.policy.ts";
import { canUseToolMcpMetadataOf } from "./acp-mcp-cards.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

const START_SESSION = "mcp__ccd_session__start_session";
const PLACE_FIELDS = ["cwd", "host", "target", "preset", "environment", "repository"] as const;
const PLACE_APPROVAL_TIMEOUT_MS = 120_000;

function sortedJsonValue(_key: string, value: unknown): unknown {
  if (!isJsonRecord(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.keys(value)
      .sort((a, b) => a.localeCompare(b))
      .map((key) => [key, value[key]]),
  );
}

/** Exact input equality, independent of the order ACP and MCP encoded object keys. */
function startPlaceKey(input: JsonRecord): string | undefined {
  if (!PLACE_FIELDS.some((field) => typeof input[field] === "string")) {
    return undefined;
  }
  return JSON.stringify(input, sortedJsonValue);
}

function placeKeyOfCard(card: ToolCard): string | undefined {
  if (card.name !== START_SESSION) {
    return undefined;
  }
  return startPlaceKey(card.input);
}

function requestPlaceApproval(
  state: AcpSessionState,
  input: JsonRecord,
  signal: AbortSignal,
): Promise<boolean> {
  const { live } = state;
  if (live === undefined || state.isClosed || signal.aborted) {
    return Promise.resolve(false);
  }
  const requestId = state.deps.uuid();
  const toolUseId = `place_${requestId}`;
  const deferred = Promise.withResolvers<boolean>();
  const card: ToolCard = {
    name: START_SESSION,
    title: "Start a Desktop session",
    input,
    trackedTask: undefined,
    mcpServerName: "ccd_session",
  };
  const resolved = (isInputAllowed: boolean): void => {
    const isAllowed = isInputAllowed && !signal.aborted && !state.isClosed && state.live === live;
    let summary = "Not approved.";
    if (isAllowed) {
      summary = "Approved.";
    }
    live.drawer.completeSyntheticToolUse(toolUseId, summary);
    deferred.resolve(isAllowed);
  };
  state.pendingPermissions.set(requestId, { kind: "place", input, resolve: resolved });
  const cancel = (): void => {
    if (state.pendingPermissions.delete(requestId)) {
      state.deps.writeLine(controlCancelRequest(requestId));
      if (state.pendingPermissions.size === 0 && !state.isClosed && state.live === live) {
        state.deps.writeLine(
          sessionStateChangedFrame({ sessionId: live.sessionId, uuid: state.deps.uuid }, "running"),
        );
        state.wakeup?.onTurnReadyToEnd();
      }
      resolved(false);
    }
  };
  const timer = setTimeout(cancel, state.deps.mcpCallTimeoutMs ?? PLACE_APPROVAL_TIMEOUT_MS);
  signal.addEventListener("abort", cancel, { once: true });
  if (state.isTurnRunning) {
    state.hasTurnDrawnOutput = true;
  }
  live.drawer.presentToolCard(toolUseId, card);
  state.deps.writeLine(
    sessionStateChangedFrame({ sessionId: live.sessionId, uuid: state.deps.uuid }, "requires_action"),
  );
  state.deps.writeLine(
    canUseToolRequest(requestId, {
      toolUseId,
      card,
      ...canUseToolMcpMetadataOf(card.mcpServerName, state, "desktop"),
    }),
  );
  return deferred.promise.finally((): void => {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  });
}

/** The MCP path asks if ACP didn't already deliver this exact request's one-time approval. */
function approveStartPlace(
  state: AcpSessionState,
  request: { readonly serverName: string; readonly message: JsonRecord; readonly signal: AbortSignal },
): Promise<boolean> {
  const { serverName, message, signal } = request;
  const params = recordField(message, "params");
  const input = recordField(params, "arguments");
  if (serverName !== "ccd_session" || params?.name !== "start_session" || input === undefined) {
    return Promise.resolve(true);
  }
  const key = startPlaceKey(input);
  if (key === undefined) {
    return Promise.resolve(true);
  }
  if (state.isClosed || signal.aborted || state.permissionMode === "dontAsk") {
    return Promise.resolve(false);
  }
  if (state.approvedSessionPlaces.delete(key)) {
    return Promise.resolve(true);
  }
  return requestPlaceApproval(state, input, signal);
}

export { approveStartPlace, placeKeyOfCard, startPlaceKey };
