import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { TranslatorRequirements } from "@seatd/protocol/pipe-translators.types";
import type { CardOwner } from "../acp/acp-card-decision.policy.ts";
import { canUseToolRequest } from "../acp/acp-control-frames.policy.ts";
import { isJsonRecord } from "../acp/acp-json.policy.ts";
import type { CanUseToolMcpMetadata } from "../acp/acp-mcp-cards.policy.ts";
import { SESSION_REQUESTS } from "../acp/acp-record-actions.policy.ts";
import { framedWire, wireObject } from "./translator-wire.policy.ts";

/** What the Desktop translator needs of a program, and what it uses of one that offers it. */
const DESKTOP_REQUIREMENTS: TranslatorRequirements = {
  translator: "desktop",
  requiredInterfaces: ["conversation@1"],
  optionalInterfaces: ["prompt@1", "task@1", "tool@1", "usage@1", "drain@1"],
  requiredActions: ["input"],
  optionalActions: [
    "interrupt",
    "permission",
    "question",
    "set_model",
    "set_effort",
    "set_mode",
    "clear",
    "stop_task",
    "stop_carried_task",
    "interrupt_session",
    ...SESSION_REQUESTS,
    "reply_mcp",
    "reply_hook",
  ],
};

const CLEAR_COMMAND_PATTERN = /^\/(?<name>[\w:-]+)(?=\s|$)/u;

const CLEAR_COMMAND_NAMES: ReadonlySet<string> = new Set(["clear", "reset", "new"]);

interface DesktopClearRequest {
  readonly uuid: string;
  readonly line: string;
  readonly oldSessionId: string;
  readonly fromGeneration: number;
}

/** A connection may name a call differently from the session. Only the scoped call is ever an action target. */
function displayedCallOf({ call, nativeCall }: Fields & { readonly call: string }): string {
  if (isName(nativeCall)) {
    return nativeCall;
  }
  return call;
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

function serverPolicyOf({ server, isAskOnly, cause }: Fields): CanUseToolMcpMetadata {
  if (!(isObject(server) && isName(server.name))) {
    return {};
  }
  const { name, source } = server;
  if (source === "dynamic" || source === "user") {
    return { mcpServer: { name, source } };
  }
  if (source !== "sdk") {
    return {};
  }
  return {
    mcpServer: { name, source },
    ...(typeof isAskOnly === "boolean" && { isServerPolicyAskOnly: isAskOnly }),
    ...(cause === "other" && { askOnlyFalseCause: cause }),
  };
}

/** Whether the card is about a tool Desktop serves itself. */
function toolOwnerOf(policy: unknown): CardOwner {
  if (isObject(policy) && isObject(policy.server) && policy.server.source === "sdk") {
    return "desktop";
  }
  return "other";
}

function canUseToolFrame(options: {
  readonly requestId: string;
  readonly toolUseId: string;
  readonly kind: "permission" | "question";
  readonly tool?: string | undefined;
  readonly title?: string | undefined;
  readonly input: Fields;
  readonly policy?: unknown;
}): string {
  let toolName = "ToolPermission";
  if (options.kind === "question") {
    toolName = "AskUserQuestion";
  }
  if (options.tool !== undefined) {
    toolName = options.tool;
  }
  const { policy, input, title, requestId, toolUseId } = options;
  if (isObject(policy) && isJsonRecord(input) && title !== undefined) {
    return framedWire(
      canUseToolRequest(requestId, {
        toolUseId,
        card: { name: toolName, title, input, trackedTask: undefined },
        ...serverPolicyOf(policy),
        isRuleAsk: policy.isRuleAsk === true,
        ...(typeof policy.hookReason === "string" && { hookReason: policy.hookReason }),
      }),
    );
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
          ["title", options.title],
          ["display_name", toolName],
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
  DESKTOP_REQUIREMENTS,
  desktopTextOf,
  displayedCallOf,
  noticeFrame,
  parseDesktopClear,
  sessionStateFrame,
  systemInitFrame,
  toolOwnerOf,
};
