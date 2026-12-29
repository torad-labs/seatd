import type { CoreFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { EMPTY_USAGE } from "../acp/acp-control.policy.ts";
import { resultFrame } from "../acp/acp-frames.policy.ts";
import { arrayField, isJsonRecord, recordField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { displayedCallOf } from "./desktop-translator.policy.ts";
import type { DesktopHost } from "./desktop-translator.types.ts";
import {
  closeLive,
  echoOf,
  handleSaidFact,
  isLiveProgram,
  liveCall,
} from "./desktop-translator-live.service.ts";
import { tellState } from "./desktop-translator-state.service.ts";
import { handleTaskFact } from "./desktop-translator-task-facts.service.ts";
import { toolResultFrame, toolUseFrame } from "./desktop-translator-turn.policy.ts";
import {
  handleInputFact,
  handleTurnEndedFact,
  handleTurnOpenedFact,
} from "./desktop-translator-turns.service.ts";
import { handleUsageFact } from "./desktop-translator-usage.service.ts";
import { framedWire } from "./translator-wire.policy.ts";

/** What a call's result says when its turn ended first, so that nobody takes the silence for an empty result. */
const CUT_CALL_TEXT = "The turn ended while this call was still running.";

/**
 * What Desktop draws the call's MCP app from, when it opened one: the server's content, and what goes beside it. A
 * page cannot tell data cut to fit the journal's line from whole data, so it is given none of a clipped fact's.
 */
function appOf({ app, isClipped }: Fields): JsonRecord | undefined {
  if (!isJsonRecord(app) || isClipped === true) {
    return undefined;
  }
  return { content: arrayField(app, "content"), ...recordField(app, "mcpMeta") };
}

function showToolResult(host: DesktopHost, result: string, isLost: boolean): string[] {
  if (isLost && host.live?.open !== undefined && host.context?.catalog.facts.messageBoundary !== undefined) {
    host.live.lostResults.push(result);
    return [];
  }
  return [...closeLive(host, "tool_use"), result];
}

function handleToolFact(
  host: DesktopHost,
  fact: Extract<CoreFact, { readonly name: "toolStarted" | "toolEnded" }>,
): string[] {
  const { call } = fact.payload;
  if (fact.name === "toolStarted") {
    if (host.openCalls.has(call)) {
      return [];
    }
    const id = displayedCallOf(fact.payload);
    host.openCalls.set(call, id);
    const { tool: name, input = {} } = fact.payload;
    const shown = { id, name, input };
    if (host.activeTurn !== undefined) {
      host.activeTurn.spoken = "";
      host.activeTurn.spokenBefore = 0;
      host.activeTurn.committedThrough = 0;
    }
    if (isLiveProgram(host)) {
      return liveCall(host, shown);
    }
    return [toolUseFrame(host.sessionId, shown, { uuid: host.nextUuid(), model: host.model })];
  }
  // A result for a call Desktop was never shown has nothing to belong to.
  if (!host.openCalls.delete(call) || (fact.payload.result === "lost" && fact.payload.isCompacted === true)) {
    return [];
  }
  let text = fact.payload.output ?? "";
  if (fact.payload.result === "lost") {
    if (host.activeTurn !== undefined) {
      host.activeTurn.isToolCut = true;
    }
    text = fact.payload.output ?? CUT_CALL_TEXT;
  }
  const isError = fact.payload.result === "error";
  const result = toolResultFrame(
    host,
    { call: displayedCallOf(fact.payload), text, isError },
    { resultUuid: fact.payload.resultUuid, toolResult: appOf(fact.payload) },
  );
  return showToolResult(host, result, fact.payload.result === "lost");
}

/** The retry failed to open, but this message did run on the lost connection. Preserve that turn's result. */
function failedAttemptOf(host: DesktopHost, fact: Extract<CoreFact, { readonly name: "input" }>): string[] {
  const { input, reason, failedAttempt } = fact.payload;
  if (!isObject(failedAttempt) || typeof reason !== "string") {
    return handleInputFact(host, fact.payload);
  }
  const { durationMs, model, window } = failedAttempt;
  if (typeof durationMs !== "number" || typeof model !== "string" || typeof window !== "number") {
    return handleInputFact(host, fact.payload);
  }
  if (!host.messages.settle(input)) {
    return [];
  }
  const frame = resultFrame(
    { sessionId: host.sessionId, uuid: () => host.nextUuid() },
    {
      userMessageUuid: input,
      stopReason: undefined,
      durationMs,
      model,
      window,
      error: reason,
      usage: EMPTY_USAGE,
    },
  );
  return [framedWire(frame), ...tellState(host)];
}

function hookAnswerOf(host: DesktopHost, fact: Extract<CoreFact, { readonly name: "input" }>): string[] {
  const { input, hookReply } = fact.payload;
  if (isObject(hookReply)) {
    const { text, model, window, error } = hookReply;
    if (typeof text === "string" && typeof model === "string" && typeof window === "number") {
      if (host.messages.settle(input)) {
        host.hookReply = { input, text, model, window, error: undefined };
        if (typeof error === "string") {
          host.hookReply.error = error;
        }
      }
      return [];
    }
  }
  return handleInputFact(host, fact.payload);
}

function droppedInputOf(host: DesktopHost, fact: Extract<CoreFact, { readonly name: "input" }>): string[] {
  if (fact.payload.hookReply !== undefined && host.context?.catalog.facts.messageBoundary !== undefined) {
    return hookAnswerOf(host, fact);
  }
  if (fact.payload.failedAttempt !== undefined) {
    return failedAttemptOf(host, fact);
  }
  return handleInputFact(host, fact.payload);
}

function handleDesktopCoreFact(host: DesktopHost, fact: CoreFact): string[] {
  switch (fact.name) {
    case "input":
      if (fact.payload.status === "dropped") {
        return droppedInputOf(host, fact);
      }
      if (fact.payload.status === "withdrawn" && fact.payload.reason === "retry_withdrawn_after_read") {
        const message = host.messages.get(fact.payload.input);
        if (message?.isGivenBack === true && host.messages.settle(message.uuid)) {
          return echoOf(host, message, true);
        }
        return [];
      }
      if (
        fact.payload.status === "withdrawn" &&
        host.hasAction("cancel_async_message") &&
        (fact.payload.reason === "cancelled" || fact.payload.reason === "cleared_on_cancel")
      ) {
        // Desktop's successful withdrawal is its answer. It may send the message again.
        host.messages.settle(fact.payload.input);
        return [];
      }
      return handleInputFact(host, fact.payload);
    case "turnOpened":
      return handleTurnOpenedFact(host, fact);
    case "said":
      return handleSaidFact(host, fact.payload);
    case "toolStarted":
    case "toolEnded":
      return handleToolFact(host, fact);
    case "turnEnded":
      return handleTurnEndedFact(host, fact.payload);
    case "taskStarted":
    case "taskEnded":
      return handleTaskFact(host, fact);
    case "usage":
      handleUsageFact(host, fact);
      return [];
    default:
      return [];
  }
}

export { handleDesktopCoreFact };
