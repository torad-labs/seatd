import type { CoreFact } from "@seatd/protocol/pipe-interfaces.types";
import type { DesktopHost } from "./desktop-translator.types.ts";
import { closeLive, handleSaidFact, isLiveProgram, liveCall } from "./desktop-translator-live.service.ts";
import { handleTaskFact } from "./desktop-translator-task-facts.service.ts";
import { toolResultFrame, toolUseFrame } from "./desktop-translator-turn.policy.ts";
import {
  handleInputFact,
  handleTurnEndedFact,
  handleTurnOpenedFact,
} from "./desktop-translator-turns.service.ts";
import { handleUsageFact } from "./desktop-translator-usage.service.ts";

/** What a call's result says when its turn ended first, so that nobody takes the silence for an empty result. */
const CUT_CALL_TEXT = "The turn ended while this call was still running.";

function handleToolFact(
  host: DesktopHost,
  fact: Extract<CoreFact, { readonly name: "toolStarted" | "toolEnded" }>,
): string[] {
  const { call } = fact.payload;
  if (fact.name === "toolStarted") {
    if (host.openCalls.has(call)) {
      return [];
    }
    host.openCalls.add(call);
    const { tool: name, input = {} } = fact.payload;
    const shown = { id: call, name, input };
    if (host.activeTurn !== undefined) {
      host.activeTurn.spoken = "";
      host.activeTurn.spokenBefore = 0;
    }
    if (isLiveProgram(host)) {
      return liveCall(host, shown);
    }
    return [toolUseFrame(host.sessionId, shown, { uuid: host.nextUuid(), model: host.model })];
  }
  // A result for a call Desktop was never shown has nothing to belong to.
  if (!host.openCalls.delete(call)) {
    return [];
  }
  let text = fact.payload.output ?? "";
  if (fact.payload.result === "lost") {
    if (host.activeTurn !== undefined) {
      host.activeTurn.isToolCut = true;
    }
    text = CUT_CALL_TEXT;
  }
  const isError = fact.payload.result === "error";
  return [
    ...closeLive(host, "tool_use"),
    toolResultFrame(host.sessionId, { call, text, isError }, { uuid: host.nextUuid() }),
  ];
}

function handleDesktopCoreFact(host: DesktopHost, fact: CoreFact): string[] {
  switch (fact.name) {
    case "input":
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
