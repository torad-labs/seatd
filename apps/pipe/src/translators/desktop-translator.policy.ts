import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { TranslatorRequirements } from "@seatd/protocol/pipe-translators.types";
import type { CardOwner } from "../acp/acp-card-decision.policy.ts";
import { canUseToolRequest, controlCancelRequest } from "../acp/acp-control-frames.policy.ts";
import { sessionStateChangedFrame } from "../acp/acp-frames.policy.ts";
import { isJsonRecord } from "../acp/acp-json.policy.ts";
import type { CanUseToolMcpMetadata } from "../acp/acp-mcp-cards.policy.ts";
import { notificationFrame } from "../acp/acp-notifications.policy.ts";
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
    "stop_task",
    "stop_carried_task",
    "interrupt_session",
    ...SESSION_REQUESTS,
    "reply_mcp",
    "reply_hook",
  ],
};

/** A connection may name a call differently from the session. Only the scoped call is ever an action target. */
function displayedCallOf({ call, nativeCall }: Fields & { readonly call: string }): string {
  if (isName(nativeCall)) {
    return nativeCall;
  }
  return call;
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
  return framedWire(sessionStateChangedFrame({ sessionId, uuid: (): string => options.uuid }, state));
}

/** A line of the program's own in the transcript, which is nobody's message. */
function noticeFrame(sessionId: string, content: string, options: { readonly uuid: string }): string {
  return framedWire(
    notificationFrame(sessionId, options.uuid, { subtype: "informational", level: "notice", content }),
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
  return framedWire(controlCancelRequest(requestId));
}

export {
  cancelCardFrame,
  canUseToolFrame,
  DESKTOP_REQUIREMENTS,
  displayedCallOf,
  noticeFrame,
  sessionStateFrame,
  systemInitFrame,
  toolOwnerOf,
};
