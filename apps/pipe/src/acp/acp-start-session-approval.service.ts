import type { CallApproval, JsonRecord, ToolCard } from "./acp.types.ts";
import { permissionInputKey } from "./acp-card-decision.policy.ts";
import { recordField } from "./acp-json.policy.ts";
import { START_SESSION } from "./acp-launch-rules.policy.ts";
import { askOwnCard } from "./acp-own-card.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

const PLACE_FIELDS = ["cwd", "host", "target", "preset", "environment", "repository"] as const;
const PLACE_APPROVAL_TIMEOUT_MS = 120_000;

/** The exact-input key of a start-session call that names a place; undefined when it names none. */
function startPlaceKey(input: JsonRecord): string | undefined {
  if (!PLACE_FIELDS.some((field) => typeof input[field] === "string")) {
    return undefined;
  }
  return permissionInputKey(input);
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

function requestPlaceApproval(
  state: AcpSessionState,
  { input, inputKey, signal }: { input: JsonRecord; inputKey: string; signal: AbortSignal },
): Promise<CallApproval> {
  const card: ToolCard = {
    name: START_SESSION,
    title: "Start a Desktop session",
    input,
    trackedTask: undefined,
    mcpServerName: "ccd_session",
  };
  return askOwnCard(state, {
    subject: "place",
    card,
    inputKey,
    signal,
    fallbackTimeoutMs: PLACE_APPROVAL_TIMEOUT_MS,
    isRuleAsk: state.launchRules?.shouldAsk,
    isForbidden: (): boolean => state.launchRules?.isDenied === true,
  });
}

/** The MCP path asks if ACP didn't already deliver this exact request's one-time approval. */
function approveStartPlace(
  state: AcpSessionState,
  request: { readonly serverName: string; readonly message: JsonRecord; readonly signal: AbortSignal },
): Promise<CallApproval> {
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
  const approvedToolUseId = state.approvedSessionPlaces.get(key);
  if (approvedToolUseId !== undefined) {
    state.approvedSessionPlaces.delete(key);
    return Promise.resolve({ approved: true, toolUseId: approvedToolUseId });
  }
  return requestPlaceApproval(state, { input, inputKey: key, signal });
}

export { approveStartPlace, placeKeyOfCard };
