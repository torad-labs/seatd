import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { TranslatorAction } from "@seatd/protocol/pipe-translators.types";
import type { JsonRecord } from "../acp/acp.types.ts";
import { compactBoundaryFrame, compactingStatusFrame } from "../acp/acp-compaction.policy.ts";
import { mcpMessageRequest } from "../acp/acp-control-frames.policy.ts";
import { UNSUPPORTED_CODE } from "../acp/acp-desktop-commands.policy.ts";
import { hookCallbackRequest } from "../acp/acp-desktop-hooks.policy.ts";
import { systemInitFrame, userReplayFrame } from "../acp/acp-frames.policy.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import type { AppliedMcpServer } from "../acp/acp-mcp-status.types.ts";
import { notificationFrame } from "../acp/acp-notifications.policy.ts";
import { cancelCardFrame } from "./desktop-translator.policy.ts";
import type { DesktopHost } from "./desktop-translator.types.ts";
import { echoOf, messageBoundary } from "./desktop-translator-live.service.ts";
import { tellState } from "./desktop-translator-state.service.ts";
import { taskDisplayOf } from "./desktop-translator-task-facts.service.ts";
import { toolResultFrame } from "./desktop-translator-turn.policy.ts";
import { framedWire } from "./translator-wire.policy.ts";

/** A server's name and connection state alone go in the initial roster. */
function serverIn({ name, status }: JsonRecord): AppliedMcpServer[] {
  if (
    isName(name) &&
    (status === "connected" || status === "failed" || status === "pending" || status === "disabled")
  ) {
    return [{ name, status }];
  }
  return [];
}

function opened(host: DesktopHost, notice: JsonRecord): string[] {
  const { cwd, model, mode, version } = notice;
  if (host.hasEmittedInit || !isName(cwd) || !isName(model) || !isName(mode) || !isName(version)) {
    return [];
  }
  host.hasEmittedInit = true;
  return [
    framedWire(
      systemInitFrame(
        { sessionId: host.sessionId, uuid: () => host.nextUuid() },
        {
          cwd,
          model,
          permissionMode: mode,
          version,
          capabilities: arrayField(notice, "capabilities").filter(isName),
          commands: arrayField(notice, "commands")
            .filter(isName)
            .map((name) => ({ name, description: "", hint: "" })),
          skills: arrayField(notice, "skills").filter(isName),
          mcpServers: arrayField(notice, "servers").filter(isJsonRecord).flatMap(serverIn),
        },
      ),
    ),
  ];
}

/** An agent can describe a change, never supply the frame, set permissions or ask for a control. */
function eventOf(notice: JsonRecord): JsonRecord | undefined {
  if (notice.status !== "message" || !isName(notice.text)) {
    return undefined;
  }
  let level = "notice";
  if (notice.level === "warning") {
    level = "warning";
  }
  return { subtype: "informational", content: notice.text, level };
}

/** A hook of Desktop's own the program runs before a call: asked under the id Desktop was shown the call by. */
function hookCall(host: DesktopHost, generation: number, payload: Fields): string[] {
  const { id, callback, call, input } = payload;
  if (
    !(isName(id) && isName(callback) && isName(call) && isJsonRecord(input) && host.hasAction("reply_hook"))
  ) {
    return [];
  }
  const request = JSON.stringify([generation, "hook", id]);
  host.sdkCalls.set(request, { id, reply: "reply_hook" });
  return [framedWire(hookCallbackRequest(request, { callbackId: callback, toolUseId: call, input }))];
}

/** An SDK reply is associated only with the live call that asked for it, never with a tool permission. */
function sdkCall(host: DesktopHost, { name, generation, payload }: AdapterFact): string[] {
  const { id, server, message } = payload;
  if (name === "hookCall") {
    return hookCall(host, generation, payload);
  }
  if (name === "hookCancelled") {
    const asked = JSON.stringify([generation, "hook", id]);
    if (host.sdkCalls.delete(asked)) {
      return [cancelCardFrame(asked)];
    }
    return [];
  }
  if (!(isName(id) && host.hasAction("reply_mcp"))) {
    return [];
  }
  const request = JSON.stringify([generation, "mcp", id]);
  if (name === "mcpCancelled" && host.sdkCalls.delete(request)) {
    return [cancelCardFrame(request)];
  }
  if (name === "mcpCall" && isName(server) && isJsonRecord(message) && !host.sdkCalls.has(request)) {
    host.sdkCalls.set(request, { id, reply: "reply_mcp" });
    return [framedWire(mcpMessageRequest(request, { serverName: server, message }))];
  }
  return [];
}

/** A compaction may already have happened before anyone saw it start. Only end a status that was shown. */
function compactionNotices(host: DesktopHost, { parents, payload }: AdapterFact): string[] {
  const context = { sessionId: host.sessionId, uuid: (): string => host.nextUuid() };
  if (payload.status === "started") {
    return [framedWire(compactingStatusFrame(context, "compacting"))];
  }
  if (payload.status === "abandoned") {
    return [framedWire(compactingStatusFrame(context, "over"))];
  }
  const { tokensBefore } = payload;
  if (
    payload.status !== "finished" ||
    typeof tokensBefore !== "number" ||
    !Number.isSafeInteger(tokensBefore) ||
    tokensBefore < 0
  ) {
    return [];
  }
  host.contextTokens = undefined;
  const frames: string[] = [];
  if (parents.length > 0) {
    frames.push(framedWire(compactingStatusFrame(context, "compacted")));
  }
  frames.push(framedWire(compactBoundaryFrame(context, tokensBefore)));
  return frames;
}

/** A socket peer's echo is a display only. It neither creates a client action nor marks input as read. */
function shownInput(host: DesktopHost, payload: Fields): string[] {
  if (!isName(payload.input)) {
    return [];
  }
  const message = host.messages.get(payload.input);
  const { peer } = payload;
  if (message !== undefined || !isJsonRecord(peer)) {
    return echoOf(host, message, true);
  }
  const origin = recordField(peer, "origin");
  if (origin?.kind !== "peer" || typeof peer.content !== "string") {
    return [];
  }
  const line = wireObject([
    ["type", "user"],
    ["isMeta", true],
    ["parent_tool_use_id", null],
    ["priority", "next"],
    ["message", { role: "user", content: peer.content }],
    ["origin", origin],
  ]);
  return [framedWire(userReplayFrame(host.sessionId, line, { uuid: payload.input }))];
}

function noticesOf(host: DesktopHost, fact: AdapterFact): string[] {
  const { name, payload } = fact;
  if (host.context?.catalog.facts[name] === undefined || payload.isClipped === true) {
    return [];
  }
  if (name === "compaction") {
    return compactionNotices(host, fact);
  }
  if (name === "taskStopRefused" && isName(payload.action) && payload.code === UNSUPPORTED_CODE) {
    const pending = host.pendingControls.get(payload.action);
    if (pending?.subtype === "stop_task") {
      host.pendingControls.set(payload.action, { ...pending, isUnsupported: true });
    }
    return [];
  }
  if (name === "taskProgress" || name === "taskRow" || name === "taskList") {
    return taskDisplayOf(host, fact);
  }
  if (name === "inputShown") {
    return shownInput(host, payload);
  }
  if (name === "messageBoundary") {
    return messageBoundary(host, payload);
  }
  if (name !== "notice" || !isJsonRecord(payload)) {
    return sdkCall(host, fact);
  }
  return notificationOf(host, payload);
}

function notificationOf(host: DesktopHost, payload: JsonRecord): string[] {
  if (payload.status === "activity" && (payload.state === "running" || payload.state === "idle")) {
    return tellState(host, payload.state === "running");
  }
  if (payload.status === "toolResult") {
    const { call, text, isError } = payload;
    if (isName(call) && typeof text === "string" && typeof isError === "boolean") {
      return [toolResultFrame(host.sessionId, { call, text, isError }, { uuid: host.nextUuid() })];
    }
    return [];
  }
  if (payload.status === "opened") {
    return opened(host, payload);
  }
  const event = eventOf(payload);
  if (event === undefined) {
    return [];
  }
  return [framedWire(notificationFrame(host.sessionId, host.nextUuid(), event))];
}

function answerSdk(host: DesktopHost, response: Fields): TranslatorAction | undefined {
  const { request_id: requestId } = response;
  if (!isName(requestId)) {
    return undefined;
  }
  const asked = host.sdkCalls.get(requestId);
  if (asked === undefined || !isJsonRecord(response)) {
    return undefined;
  }
  host.sdkCalls.delete(requestId);
  const { id, reply } = asked;
  let payload: Fields = { id, error: stringField(response, "error") ?? "Desktop did not answer" };
  let result = recordField(response, "response");
  if (reply === "reply_mcp") {
    result = recordField(result, "mcp_response");
  }
  if (response.subtype === "success" && result !== undefined) {
    payload = { id, result };
  }
  return host.makeAction(host.nextActionId("sdk"), reply, { payload });
}

export { answerSdk, noticesOf };
