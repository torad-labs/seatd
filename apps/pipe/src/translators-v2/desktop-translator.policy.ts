import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { framedWire, wireObject } from "./translator-wire.policy.ts";

const CLEAR_COMMAND_PATTERN = /^\/(?<name>[\w:-]+)(?=\s|$)/u;

const CLEAR_COMMAND_NAMES: ReadonlySet<string> = new Set(["clear", "reset", "new"]);

interface DesktopClearRequest {
  readonly uuid: string;
  readonly line: string;
  readonly oldSessionId: string;
  readonly fromGeneration: number;
}

function desktopTextOf(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    if (isObject(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("");
}

function parseDesktopClear(
  line: string,
  options: { readonly record: Fields; readonly sessionId: string; readonly generation: number },
): DesktopClearRequest | undefined {
  const { record, sessionId, generation } = options;
  if (record.type !== "user" || typeof record.uuid !== "string" || record.uuid.length === 0) {
    return undefined;
  }
  if (isObject(record.origin) && record.origin.kind !== "human") {
    return undefined;
  }
  if (!isObject(record.message)) {
    return undefined;
  }
  const matched = CLEAR_COMMAND_PATTERN.exec(desktopTextOf(record.message.content).trim())?.groups?.name;
  if (matched === undefined || !CLEAR_COMMAND_NAMES.has(matched)) {
    return undefined;
  }
  return { uuid: record.uuid, line, oldSessionId: sessionId, fromGeneration: generation };
}

function systemInitFrame(options: {
  readonly sessionId: string;
  readonly uuid: string;
  readonly model: string;
  readonly permissionMode: string;
  readonly capabilities: readonly string[];
}): string {
  return framedWire(
    wireObject([
      ["type", "system"],
      ["subtype", "init"],
      ["model", options.model],
      ["permissionMode", options.permissionMode],
      ["capabilities", [...options.capabilities]],
      ["uuid", options.uuid],
      ["session_id", options.sessionId],
    ]),
  );
}

function sessionStateFrame(
  sessionId: string,
  state: "running" | "idle" | "requires_action",
  options: { readonly uuid: string },
): string {
  return framedWire(
    wireObject([
      ["type", "system"],
      ["subtype", "session_state_changed"],
      ["state", state],
      ["uuid", options.uuid],
      ["session_id", sessionId],
    ]),
  );
}

/** A line of the program's own in the transcript, which is nobody's message. */
function noticeFrame(sessionId: string, content: string, options: { readonly uuid: string }): string {
  return framedWire(
    wireObject([
      ["type", "system"],
      ["subtype", "informational"],
      ["level", "notice"],
      ["content", content],
      ["uuid", options.uuid],
      ["session_id", sessionId],
    ]),
  );
}

/** Said on a card whose program told no more than that it wants to run something, so nobody takes it for the call. */
const UNKNOWN_INPUT = "The program did not say what this call's arguments are.";

/** What a card shows as its call's input: the call's own, or what is known of it and that its arguments are not. */
function cardInputOf(prompt: {
  readonly prompt: string;
  readonly title?: string | undefined;
  readonly input?: Fields | undefined;
}): Fields {
  return (
    prompt.input ??
    wireObject([
      ["prompt", prompt.prompt],
      ["title", prompt.title],
      ["note", UNKNOWN_INPUT],
    ])
  );
}

function canUseToolFrame(options: {
  readonly requestId: string;
  readonly toolUseId: string;
  readonly kind: "permission" | "question";
  readonly tool?: string | undefined;
  readonly input: Fields;
}): string {
  let toolName = "ToolPermission";
  if (options.kind === "question") {
    toolName = "AskUserQuestion";
  }
  if (options.tool !== undefined) {
    toolName = options.tool;
  }
  return framedWire(
    wireObject([
      ["type", "control_request"],
      ["request_id", options.requestId],
      [
        "request",
        wireObject([
          ["subtype", "can_use_tool"],
          ["tool_name", toolName],
          ["tool_use_id", options.toolUseId],
          ["input", options.input],
        ]),
      ],
    ]),
  );
}

function cancelCardFrame(requestId: string): string {
  return framedWire(
    wireObject([
      ["type", "control_cancel_request"],
      ["request_id", requestId],
    ]),
  );
}

export type { DesktopClearRequest };
export {
  cancelCardFrame,
  canUseToolFrame,
  cardInputOf,
  desktopTextOf,
  noticeFrame,
  parseDesktopClear,
  sessionStateFrame,
  systemInitFrame,
};
