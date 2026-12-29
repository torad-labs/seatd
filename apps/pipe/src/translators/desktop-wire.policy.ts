import { isJsonRecord, parseJsonRecordLine, stringField, wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord, JsonValue } from "../acp/acp-json.types.ts";
import { incoming } from "./desktop-callbacks.policy.ts";
import { capabilities, envelopes, nested, routing, systems } from "./desktop-events.policy.ts";
import { desktopKeys } from "./desktop-keys.policy.ts";
import type { outgoing } from "./desktop-requests.policy.ts";

type Fields = Readonly<Record<string, readonly string[]>>;
// Fields recovered from the UI address spread, network probe and redacted callback corpus.
interface OpenFields {
  [desktopKeys.sandboxHostCommand]: "command" | "cwd" | "wants_unfiltered" | "wants_local_ports";
  [desktopKeys.checkNetworkRequest]: "method" | "url";
  [desktopKeys.uiPromptEdit]: "text" | "cursor" | "key" | "by" | "surface" | "client_id";
  [desktopKeys.uiClientPress]: "component" | "plugin" | "instance_id" | "client" | "module";
  [desktopKeys.uiMessage]: "component" | "plugin" | "instance_id" | "client" | "module";
  [desktopKeys.uiClientFault]: "component" | "plugin" | "instance_id" | "client" | "module";
  [desktopKeys.uiPromptPaint]: "text";
  [desktopKeys.uiPromptFill]: "text";
  [desktopKeys.uiCopy]: "text";
  [desktopKeys.uiPromptSuggest]: "suggestion";
}
type Extra<K> = K extends keyof OpenFields ? OpenFields[K] : never;
type Variant<V extends Fields> = {
  [K in keyof V & string]: {
    readonly name: K;
    readonly payload: Readonly<Partial<Record<V[K][number] | Extra<K>, JsonValue>>>;
  };
}[keyof V & string];

interface UserInput {
  readonly type: "user";
  readonly id: string;
  readonly session: string;
  readonly content: string | readonly JsonRecord[];
  readonly priority?: "default" | "next" | "later" | "now";
  readonly isImmediate?: boolean;
  readonly isQuick?: boolean;
  readonly timestamp?: string;
  readonly origin?: JsonRecord;
}
type Call = { readonly type: "control_request"; readonly id: string } & Variant<typeof outgoing>;
type Callback = { readonly id: string } & Variant<typeof incoming>;
type DesktopInput =
  | UserInput
  | Call
  | { readonly type: "control_cancel_request"; readonly id: string }
  | {
      readonly type: "control_response";
      readonly id: string;
      readonly result: JsonRecord;
      readonly error?: string;
    }
  | { readonly type: "update_environment_variables"; readonly id: string; readonly variables: JsonRecord };

function controlRequest(id: string, name: string, fields: JsonRecord): JsonRecord {
  return wireObject([
    ["type", "control_request"],
    ["request_id", id],
    ["request", { ...fields, subtype: name }],
  ]);
}

function encodeDesktop(input: DesktopInput): string {
  switch (input.type) {
    case "control_request":
      return JSON.stringify(controlRequest(input.id, input.name, input.payload));
    case "user":
      return JSON.stringify(
        wireObject([
          ["type", input.type],
          ["uuid", input.id],
          ["session_id", input.session],
          ["parent_tool_use_id", null],
          ["client_platform", "desktop_app"],
          ["timestamp", input.timestamp],
          ["origin", input.origin],
          ["priority", input.priority],
          ["send_now", input.isImmediate],
          ["quick_reply", input.isQuick],
          ["message", { role: "user", content: input.content }],
        ]),
      );
    case "control_response": {
      const failure = input.error !== undefined;
      let subtype = "success";
      let body: JsonRecord | undefined = input.result;
      if (failure) {
        subtype = "error";
        body = undefined;
      }
      const response = wireObject([
        ["request_id", input.id],
        ["subtype", subtype],
        ["response", body],
        ["error", input.error],
      ]);
      return JSON.stringify({ type: input.type, response });
    }
    case "control_cancel_request":
      return JSON.stringify(
        wireObject([
          ["type", input.type],
          ["request_id", input.id],
        ]),
      );
    case "update_environment_variables":
      return JSON.stringify(
        wireObject([
          ["type", input.type],
          ["request_id", input.id],
          ["variables", input.variables],
        ]),
      );
    default:
      throw new Error("Unsupported Desktop input");
  }
}

function replyToDesktopCallback(callback: Callback, result: JsonRecord): DesktopInput {
  const { id, name, payload } = callback;
  if (name === "can_use_tool") {
    return {
      type: "control_response",
      id,
      result: { ...result, [desktopKeys.replyToolUseId]: payload.tool_use_id },
    };
  }
  return { type: "control_response", id, result };
}

function known<V extends Fields>(catalog: V, name: string): name is keyof V & string {
  return Object.hasOwn(catalog, name);
}

function readDesktopOutput(
  line: string,
): { readonly frame: JsonRecord; readonly variants: readonly string[] } | undefined {
  const frame = parseJsonRecordLine(line);
  const type = stringField(frame, "type");
  if (frame === undefined || type === undefined || !(known(envelopes, type) || known(routing, type))) {
    return undefined;
  }
  const variants: string[] = [type];
  if (type === "system" && !addSystem(frame, variants)) {
    return undefined;
  }
  if (type === "control_request") {
    if (
      !isJsonRecord(frame.request) ||
      typeof frame.request.subtype !== "string" ||
      !known(incoming, frame.request.subtype) ||
      typeof frame.request_id !== "string" ||
      frame.request_id.length === 0
    ) {
      return undefined;
    }
    variants.push(frame.request.subtype);
  }
  if (type === "stream_event" && isJsonRecord(frame.event)) {
    appendNested(variants, [frame.event, frame.event.content_block, frame.event.delta]);
  }
  if (isJsonRecord(frame.message) && Array.isArray(frame.message.content)) {
    appendNested(variants, frame.message.content);
  }
  return { frame, variants };
}

function addSystem(frame: JsonRecord, variants: string[]): boolean {
  const subtype = stringField(frame, "subtype");
  if (subtype === undefined || !known(systems, subtype)) {
    return false;
  }
  variants.push(`system/${subtype}`);
  if (subtype === "init" && Array.isArray(frame.capabilities)) {
    for (const feature of frame.capabilities) {
      if (typeof feature === "string" && known(capabilities, feature)) {
        variants.push(feature);
      }
    }
  }
  return true;
}

function appendNested(variants: string[], blocks: readonly unknown[]): void {
  for (const block of blocks) {
    if (isJsonRecord(block) && typeof block.type === "string" && known(nested, block.type)) {
      variants.push(block.type);
    }
  }
}

export type { Call, Callback, DesktopInput, UserInput };
export { controlRequest, encodeDesktop, known, readDesktopOutput, replyToDesktopCallback };
