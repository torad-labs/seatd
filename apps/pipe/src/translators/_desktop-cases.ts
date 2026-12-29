/** Deterministic, synthetic values for the production Desktop wire definitions. No credentials or external targets. */
import type { JsonRecord } from "../acp/acp-json.types.ts";
import {
  a,
  b,
  opener,
  path,
  rpc,
  samples,
  server,
  session,
  stamp,
  task,
  tool,
  uuid,
} from "./_desktop-samples.ts";
import { incoming } from "./desktop-callbacks.policy.ts";
import { desktopKeys } from "./desktop-keys.policy.ts";
import { outgoing } from "./desktop-requests.policy.ts";
import type { Call, Callback, DesktopInput, UserInput } from "./desktop-wire.policy.ts";
import { known } from "./desktop-wire.policy.ts";

const asks: { [K in Callback["name"]]: Extract<Callback, { name: K }>["payload"] } = {
  [desktopKeys.canUseTool]: {
    [desktopKeys.toolName]: "Read",
    [desktopKeys.toolUseId]: tool,
    input: { path },
  },
  elicitation: {
    [desktopKeys.mcpServerName]: server,
    [desktopKeys.elicitationId]: "item-7",
    mode: "form",
    message: "Example?",
    [desktopKeys.requestedSchema]: { type: "object", properties: {} },
  },
  [desktopKeys.hookCallback]: {
    [desktopKeys.callbackId]: "hook_0",
    input: { [desktopKeys.hookEventName]: "PreToolUse" },
    [desktopKeys.toolUseId]: tool,
  },
  [desktopKeys.hostAuthTokenRefresh]: {
    [desktopKeys.tokenState]: "not_refused",
    status: 401,
    [desktopKeys.hasWaited]: false,
  },
  [desktopKeys.mcpMessage]: { message: rpc, [desktopKeys.serverName]: server },
  [desktopKeys.oauthTokenRefresh]: { [desktopKeys.tokenState]: "not_refused" },
  [desktopKeys.remoteControlWorkSecret]: { [desktopKeys.sessionId]: session },
  [desktopKeys.requestUserDialog]: {
    [desktopKeys.dialogKind]: "example",
    payload: {},
    [desktopKeys.toolUseId]: tool,
  },
  [desktopKeys.uiCopy]: { text: "offline" },
  [desktopKeys.uiPromptFill]: { text: "offline" },
  [desktopKeys.uiPromptPaint]: { text: "offline" },
  [desktopKeys.uiPromptRead]: {},
  [desktopKeys.uiPromptSuggest]: { suggestion: "offline" },
  [desktopKeys.uiReadSelection]: {},
  [desktopKeys.uiView]: {},
};
const answers: Record<Callback["name"], JsonRecord> = {
  [desktopKeys.canUseTool]: { behavior: "deny", message: "offline" },
  elicitation: { action: "decline" },
  [desktopKeys.hookCallback]: { continue: false },
  [desktopKeys.hostAuthTokenRefresh]: { authToken: null },
  [desktopKeys.mcpMessage]: { [desktopKeys.mcpResponse]: { jsonrpc: "2.0", result: {}, id: 0 } },
  [desktopKeys.oauthTokenRefresh]: { accessToken: null },
  [desktopKeys.remoteControlWorkSecret]: { [desktopKeys.workSecret]: null },
  [desktopKeys.requestUserDialog]: { action: "cancel" },
  [desktopKeys.uiCopy]: { copied: false },
  [desktopKeys.uiPromptFill]: {},
  [desktopKeys.uiPromptPaint]: {},
  [desktopKeys.uiPromptRead]: { text: "" },
  [desktopKeys.uiPromptSuggest]: {},
  [desktopKeys.uiReadSelection]: { selection: "" },
  [desktopKeys.uiView]: {},
};
const FIRST_REQUEST = 100;
const FIRST_CALLBACK = 300;
const WRONG_SESSION = 99;
let variant = 10;
function nextVariant(): string {
  variant += 1;
  return uuid(variant);
}
interface Sample {
  name: string;
  payload: JsonRecord;
  id: string;
  type?: string;
}
function isCall(value: Sample): value is Call {
  return (
    value.type === "control_request" && known(outgoing, value.name) && value.payload === samples[value.name]
  );
}
function isCallback(value: Sample): value is Callback {
  return known(incoming, value.name) && value.payload === asks[value.name];
}
function requests(): Call[] {
  return Object.keys(outgoing).map((name, i) => {
    if (!(known(outgoing, name) && Object.hasOwn(samples, name))) {
      throw new Error("missing control case");
    }
    const value: Sample = {
      type: "control_request",
      name,
      payload: samples[name],
      id: uuid(i + FIRST_REQUEST),
    };
    if (!isCall(value)) {
      throw new Error("Unmatched case");
    }
    return value;
  });
}
function callbacks(): Callback[] {
  return Object.keys(incoming).map((name, i) => {
    if (!(known(incoming, name) && Object.hasOwn(asks, name))) {
      throw new Error("missing callback case");
    }
    const value: Sample = { name, payload: asks[name], id: uuid(i + FIRST_CALLBACK) };
    if (!isCallback(value)) {
      throw new Error("Unmatched case");
    }
    return value;
  });
}
function user(id: string, text: string, priority?: UserInput["priority"]): UserInput {
  return {
    type: "user",
    id,
    session,
    content: [{ type: "text", text }],
    timestamp: stamp,
    ...(priority !== undefined && { priority }),
  };
}

const ENV_NAME = "EXAMPLE";
const variants: readonly DesktopInput[] = [
  user(a, "A"),
  user(a, "A", "default"),
  user(a, "A", "next"),
  user(a, "A", "later"),
  user(a, "A", "now"),
  { ...user(a, "A", "next"), isImmediate: true },
  { ...user(a, "A"), content: "A" },
  {
    ...user(a, "A"),
    content: [
      { type: "text", text: "A" },
      { type: "text", text: "B" },
    ],
  },
  {
    ...user(a, "A"),
    content: [
      { type: "text", text: "A" },
      { type: "image", source: { type: "base64", [desktopKeys.mediaType]: "image/png", data: "" } },
    ],
  },
  { ...user(a, "A"), session: uuid(WRONG_SESSION) },
  user(a, ""),
  { type: "update_environment_variables", id: uuid(10), variables: { [ENV_NAME]: "offline" } },
  {
    type: "control_request",
    id: nextVariant(),
    name: "initialize",
    payload: { hooks: {}, additionalDirectories: ["./workspace"], promptSuggestions: false },
  },
  {
    type: "control_request",
    id: nextVariant(),
    name: "set_message_waiting",
    payload: { waiting: true, messages: [{ uuid: a, text: "A", [desktopKeys.imageCount]: 0 }] },
  },
  { type: "control_request", id: nextVariant(), name: "set_message_waiting", payload: { waiting: false } },
  {
    type: "control_request",
    id: nextVariant(),
    name: "update_queued_message",
    payload: { [desktopKeys.messageUuid]: b, priority: "next", [desktopKeys.beforeMessageUuid]: null },
  },
  {
    type: "control_request",
    id: nextVariant(),
    name: "interrupt",
    payload: { [desktopKeys.forUserMessageUuids]: [opener] },
  },
  {
    type: "control_request",
    id: nextVariant(),
    name: "interrupt",
    payload: { [desktopKeys.cancelQueued]: true, [desktopKeys.spareBackgroundTasks]: true },
  },
  { type: "control_request", id: nextVariant(), name: "stop_task", payload: {} },
  {
    type: "control_request",
    id: nextVariant(),
    name: "get_task_output",
    payload: { [desktopKeys.taskId]: task, liveReply: true, offset: 3 },
  },
  {
    type: "control_request",
    id: nextVariant(),
    name: "get_usage",
    payload: { [desktopKeys.skipBehaviors]: true, [desktopKeys.skipRateLimits]: true },
  },
  {
    type: "control_request",
    id: nextVariant(),
    name: "mcp_message",
    payload: { [desktopKeys.serverName]: server, message: { jsonrpc: "2.0", id: 4, method: "ping" } },
  },
  {
    type: "control_request",
    id: nextVariant(),
    name: "interrupt",
    payload: { [desktopKeys.forUserMessageUuids]: [] },
  },
  {
    type: "control_request",
    id: nextVariant(),
    name: "cancel_async_message",
    payload: { [desktopKeys.messageUuid]: a, [desktopKeys.taskId]: task },
  },
  {
    type: "control_request",
    id: nextVariant(),
    name: "update_queued_message",
    payload: { [desktopKeys.messageUuid]: a, priority: "later", [desktopKeys.beforeMessageUuid]: b },
  },
  {
    type: "control_request",
    id: nextVariant(),
    name: "initialize",
    payload: {
      hooks: {},
      sdkMcpServers: [],
      sdkMcpServerManifests: {},
      mcpServers: {},
      appendSystemPrompt: "offline",
      supportedDialogKinds: [],
    },
  },
  { type: "control_request", id: nextVariant(), name: "interrupt", payload: {} },
  { ...user(a, "A", "default"), content: "A", origin: { kind: "user" } },
  { ...user(a, "A", "next"), isQuick: true },
  { ...user(a, "A", "later"), isImmediate: true },
];

export { answers, callbacks, requests, user, variants };
