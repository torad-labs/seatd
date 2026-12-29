import { isJsonRecord, parseJsonRecordLine, stringField, wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord, JsonValue } from "../acp/acp-json.types.ts";
import {
  capabilities,
  envelopes,
  incoming,
  nested,
  outgoing,
  routing,
  systems,
} from "./desktop-vocabulary.policy.ts";

type Fields = Readonly<Record<string, readonly string[]>>;
// Fields recovered from the UI address spread, network probe and redacted callback corpus.
type OpenFields = {
  check_network_request: "method" | "url";
  ui_prompt_edit: "text" | "cursor" | "key" | "by" | "surface" | "client_id";
  ui_client_press: "component" | "plugin" | "instance_id" | "client" | "module";
  ui_message: "component" | "plugin" | "instance_id" | "client" | "module";
  ui_client_fault: "component" | "plugin" | "instance_id" | "client" | "module";
  ui_prompt_paint: "text";
  ui_prompt_fill: "text";
  ui_copy: "text";
  ui_prompt_suggest: "suggestion";
};
type Extra<K> = K extends keyof OpenFields ? OpenFields[K] : never;
type Variant<V extends Fields> = {
  [K in keyof V & string]: {
    readonly name: K;
    readonly data: Readonly<Partial<Record<V[K][number] | Extra<K>, JsonValue>>>;
  };
}[keyof V & string];

type UserInput = {
  readonly type: "user";
  readonly id: string;
  readonly session: string;
  readonly content: string | readonly JsonRecord[];
  readonly priority?: "default" | "next" | "later" | "now";
  readonly immediate?: boolean;
  readonly quick?: boolean;
  readonly timestamp?: string;
  readonly origin?: JsonRecord;
};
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
      return JSON.stringify(controlRequest(input.id, input.name, input.data));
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
          ["send_now", input.immediate],
          ["quick_reply", input.quick],
          ["message", { role: "user", content: input.content }],
        ]),
      );
    case "control_response": {
      const failure = input.error !== undefined;
      const response = wireObject([
        ["request_id", input.id],
        ["subtype", failure ? "error" : "success"],
        ["response", failure ? undefined : input.result],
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
  }
}

function replyToDesktopCallback(callback: Callback, result: JsonRecord): DesktopInput {
  const { id, name, data } = callback;
  if (name === "can_use_tool") {
    return { type: "control_response", id, result: { ...result, toolUseID: data.tool_use_id } };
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
  if (!(frame && type) || !(known(envelopes, type) || known(routing, type))) return undefined;
  const variants = [type];
  if (type === "system") {
    const subtype = stringField(frame, "subtype");
    if (!(subtype && known(systems, subtype))) return undefined;
    variants.push("system/" + subtype);
    if (subtype === "init" && Array.isArray(frame.capabilities)) {
      for (const item of frame.capabilities)
        if (typeof item === "string" && known(capabilities, item)) variants.push(item);
    }
  }
  if (type === "control_request") {
    if (
      !isJsonRecord(frame.request) ||
      typeof frame.request.subtype !== "string" ||
      !known(incoming, frame.request.subtype) ||
      !frame.request_id
    )
      return undefined;
    variants.push(frame.request.subtype);
  }
  if (type === "stream_event" && isJsonRecord(frame.event)) {
    for (const block of [frame.event, frame.event.content_block, frame.event.delta]) {
      if (isJsonRecord(block) && typeof block.type === "string" && known(nested, block.type))
        variants.push(block.type);
    }
  }
  if (isJsonRecord(frame.message) && Array.isArray(frame.message.content)) {
    for (const block of frame.message.content)
      if (isJsonRecord(block) && typeof block.type === "string" && known(nested, block.type))
        variants.push(block.type);
  }
  return { frame, variants };
}

export type { Call, Callback, DesktopInput, UserInput };
export {
  capabilities,
  controlRequest,
  encodeDesktop,
  envelopes,
  incoming,
  known,
  nested,
  outgoing,
  readDesktopOutput,
  replyToDesktopCallback,
  routing,
  systems,
};
