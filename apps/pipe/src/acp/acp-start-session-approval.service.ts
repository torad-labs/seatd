import { SYSTEM_TIMER } from "../pipe/pipe-timer.service.ts";
import type { JsonRecord, ToolCard } from "./acp.types.ts";
import { closeCard } from "./acp-card-close.service.ts";
import { canUseToolRequest, controlCancelRequest } from "./acp-control-frames.policy.ts";
import { tellSessionState } from "./acp-desktop-state.service.ts";
import { isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import { START_SESSION } from "./acp-launch-rules.policy.ts";
import { canUseToolMcpMetadataOf } from "./acp-mcp-cards.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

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
  return permissionInputKey(input);
}

function permissionInputKey(input: JsonRecord): string {
  return JSON.stringify(input, sortedJsonValue);
}

function placeKeyOfCard(card: ToolCard, ask = false): string | undefined {
  if (card.name !== START_SESSION) {
    return undefined;
  }
  if (ask) {
    return permissionInputKey(card.input);
  }
  return startPlaceKey(card.input);
}

function approvedArgumentsMatch(body: JsonRecord, inputKey: string): boolean {
  if (body.updatedInput === undefined) {
    return true;
  }
  const updated = recordField(body, "updatedInput");
  return updated !== undefined && permissionInputKey(updated) === inputKey;
}

/** Desktop can deny, fail to answer, or approve a different input. Only the exact request may run. */
function permissionDecision(
  response: JsonRecord,
  expected: { readonly inputKey: string; readonly toolUseId: string },
): true | string {
  if (response.subtype === "error") {
    const reason = stringField(response, "error");
    if (reason !== undefined && reason.length > 0) {
      return `Desktop session approval failed: ${reason}`;
    }
    return "Desktop session approval failed.";
  }
  const body = recordField(response, "response");
  if (response.subtype === "success" && body?.behavior === "deny") {
    const reason = stringField(body, "message");
    if (reason !== undefined && reason.length > 0) {
      return `Desktop declined the session location: ${reason}`;
    }
    return "Desktop declined the session location.";
  }
  if (response.subtype !== "success" || body?.behavior !== "allow") {
    return "Desktop returned an invalid session approval.";
  }
  if (body.toolUseID !== undefined && body.toolUseID !== expected.toolUseId) {
    return "Desktop answered a different tool call.";
  }
  if (!approvedArgumentsMatch(body, expected.inputKey)) {
    return "Desktop approved different session arguments.";
  }
  return true;
}

/** The same check for a change card Desktop presents for the call itself: the words name the change, not a place. */
function changeDecision(
  response: JsonRecord,
  expected: { readonly inputKey: string; readonly toolUseId: string },
): true | string {
  if (response.subtype === "error") {
    const reason = stringField(response, "error");
    if (reason !== undefined && reason.length > 0) {
      return `Desktop approval failed: ${reason}`;
    }
    return "Desktop approval failed.";
  }
  const body = recordField(response, "response");
  if (response.subtype === "success" && body?.behavior === "deny") {
    const reason = stringField(body, "message");
    if (reason !== undefined && reason.length > 0) {
      return `Desktop declined the change: ${reason}`;
    }
    return "Desktop declined the change.";
  }
  if (response.subtype !== "success" || body?.behavior !== "allow") {
    return "Desktop returned an invalid approval.";
  }
  if (body.toolUseID !== undefined && body.toolUseID !== expected.toolUseId) {
    return "Desktop answered a different tool call.";
  }
  if (!approvedArgumentsMatch(body, expected.inputKey)) {
    return "Desktop approved different arguments.";
  }
  return true;
}

function requestPlaceApproval(
  state: AcpSessionState,
  { input, inputKey, signal }: { input: JsonRecord; inputKey: string; signal: AbortSignal },
): Promise<true | string> {
  const { live } = state;
  if (live === undefined || state.isClosed || signal.aborted) {
    return Promise.resolve("Session approval cancelled: the requesting session is no longer active.");
  }
  const requestId = state.deps.uuid();
  const toolUseId = `place_${requestId}`;
  const deferred = Promise.withResolvers<true | string>();
  const card: ToolCard = {
    name: START_SESSION,
    title: "Start a Desktop session",
    input,
    trackedTask: undefined,
    mcpServerName: "ccd_session",
  };
  const resolved = (decision: true | string): void => {
    let outcome = decision;
    if (signal.aborted || state.isClosed || state.live !== live) {
      outcome = "Session approval cancelled: the requesting session is no longer active.";
    }
    if (outcome === true && state.launchRules?.isDenied === true) {
      outcome = "Desktop permissions prohibit starting a session.";
    }
    if (outcome === true) {
      live.drawer.completeSyntheticToolUse(toolUseId, "Approved.");
    } else {
      live.drawer.completeSyntheticToolUse(toolUseId, outcome, { isError: true });
    }
    deferred.resolve(outcome);
  };
  state.pendingPermissions.set(requestId, { kind: "place", inputKey, toolUseId, resolve: resolved });
  const cancel = (): void => {
    if (closeCard(state, requestId) !== undefined) {
      state.deps.writeLine(controlCancelRequest(requestId));
      if (!state.isClosed && state.live === live) {
        tellSessionState(state);
      }
      resolved("Desktop session approval timed out.");
    }
  };
  const stopTimer = afterCardWait(state, PLACE_APPROVAL_TIMEOUT_MS, cancel);
  signal.addEventListener("abort", cancel, { once: true });
  if (state.isTurnRunning) {
    state.hasTurnDrawnOutput = true;
  }
  live.drawer.presentToolCard(toolUseId, card);
  tellSessionState(state, live);
  state.deps.writeLine(
    canUseToolRequest(requestId, {
      toolUseId,
      card,
      ...canUseToolMcpMetadataOf(card.mcpServerName, state, "desktop"),
      isRuleAsk: state.launchRules?.shouldAsk,
    }),
  );
  return deferred.promise.finally((): void => {
    stopTimer();
    signal.removeEventListener("abort", cancel);
  });
}

/**
 * Calls `cancel` once a card of the translator's own has waited for Desktop's answer as long as it may, on the session's
 * clock; the function it returns stops that wait.
 */
function afterCardWait(state: AcpSessionState, fallbackMs: number, cancel: () => void): () => void {
  return (state.deps.turnTimer ?? SYSTEM_TIMER).after(state.deps.mcpCallTimeoutMs ?? fallbackMs, cancel);
}

/** The MCP path asks if ACP didn't already deliver this exact request's one-time approval. */
function approveStartPlace(
  state: AcpSessionState,
  request: { readonly serverName: string; readonly message: JsonRecord; readonly signal: AbortSignal },
): Promise<true | string> {
  const { serverName, message, signal } = request;
  const params = recordField(message, "params");
  if (serverName !== "ccd_session" || params?.name !== "start_session") {
    return Promise.resolve(true);
  }
  if (state.launchRules?.isDenied === true) {
    return Promise.resolve("Desktop permissions prohibit starting a session.");
  }
  const input = recordField(params, "arguments");
  if (input === undefined) {
    return Promise.resolve("Desktop session arguments must be an object.");
  }
  let key = startPlaceKey(input);
  if (state.launchRules?.shouldAsk === true && key === undefined) {
    key = permissionInputKey(input);
  }
  if (key === undefined) {
    return Promise.resolve(true);
  }
  if (state.isClosed || signal.aborted) {
    return Promise.resolve("Session approval cancelled: the requesting session is no longer active.");
  }
  if (state.permissionMode === "dontAsk") {
    return Promise.resolve("Session location requires Desktop approval, but dontAsk prevents a request.");
  }
  if (state.approvedSessionPlaces.delete(key)) {
    return Promise.resolve(true);
  }
  return requestPlaceApproval(state, { input, inputKey: key, signal });
}

export {
  afterCardWait,
  approveStartPlace,
  changeDecision,
  permissionDecision,
  permissionInputKey,
  placeKeyOfCard,
};
