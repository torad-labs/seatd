import type { CoreFact, CorePayloads } from "@seatd/protocol/pipe-interfaces.types";
import { commandLifecycleFrame } from "../acp/acp-command-lifecycle.policy.ts";
import {
  cancelCardFrame,
  canUseToolFrame,
  cardInputOf,
  sessionStateFrame,
} from "./desktop-translator.policy.ts";
import type { DesktopFactHost, PendingInput } from "./desktop-translator.types.ts";
import { handleTaskFact } from "./desktop-translator-task-facts.service.ts";
import {
  assistantTextFrame,
  toolResultFrame,
  toolUseFrame,
  turnResultFrame,
  unrunMessageFrame,
  userEchoFrame,
} from "./desktop-translator-turn.policy.ts";
import { framedWire } from "./translator-wire.policy.ts";

/** What a call's result says when its turn ended first, so that nobody takes the silence for an empty result. */
const CUT_CALL_TEXT = "The turn ended while this call was still running.";

/** Desktop's own message, shown back to it once: the program has it. */
function echoOf(host: DesktopFactHost, pending: PendingInput): string[] {
  if (pending.isEchoed) {
    return [];
  }
  pending.isEchoed = true;
  return [userEchoFrame(host.sessionId, pending.line, { uuid: pending.uuid })];
}

function lifecycleOf(host: DesktopFactHost, pending: PendingInput, state: "queued" | "started"): string[] {
  if (!pending.isDesktops) {
    return [];
  }
  return [framedWire(commandLifecycleFrame(host.sessionId, { uuid: pending.uuid, state }))];
}

function handleInputFact(
  host: DesktopFactHost,
  fact: Extract<CoreFact, { readonly name: "input" }>,
): string[] {
  const { input, status } = fact.payload;
  const pending = host.pendingInputs.get(input);
  if (pending === undefined) {
    return [];
  }
  switch (status) {
    case "accepted":
      return lifecycleOf(host, pending, "queued");
    case "entered":
    case "absorbed":
      pending.isInTurn = true;
      return echoOf(host, pending);
    case "requeued":
      pending.isInTurn = false;
      pending.isRequeued = true;
      return [];
    case "withdrawn":
    case "dropped":
      host.pendingInputs.delete(input);
      host.answeredInputs.add(input);
      return [
        unrunMessageFrame(
          host.sessionId,
          { uuid: input, error: `The message was ${status} before a turn ran it.` },
          { uuid: host.nextUuid() },
        ),
      ];
    default:
      return [];
  }
}

function handleTurnOpenedFact(
  host: DesktopFactHost,
  fact: Extract<CoreFact, { readonly name: "turnOpened" }>,
): string[] {
  const { turn, opener } = fact.payload;
  host.activeTurn = { turn, opener, isInterrupted: false };
  host.isToolCut = false;
  const running = sessionStateFrame(host.sessionId, "running", { uuid: host.nextUuid() });
  const pending = host.pendingInputs.get(opener ?? "");
  if (pending === undefined) {
    return [running];
  }
  pending.isInTurn = true;
  return [...echoOf(host, pending), running, ...lifecycleOf(host, pending, "started")];
}

function handleToolFact(
  host: DesktopFactHost,
  fact: Extract<CoreFact, { readonly name: "toolStarted" | "toolEnded" }>,
): string[] {
  const { call } = fact.payload;
  if (fact.name === "toolStarted") {
    host.openCalls.add(call);
    const { tool: name, input } = fact.payload;
    return [
      toolUseFrame(
        host.sessionId,
        { id: call, name, input: input ?? {} },
        { uuid: host.nextUuid(), model: host.model },
      ),
    ];
  }
  // A result for a call Desktop was never shown has nothing to belong to.
  if (!host.openCalls.delete(call)) {
    return [];
  }
  let text = fact.payload.output ?? "";
  if (fact.payload.result === "lost") {
    host.isToolCut = true;
    text = CUT_CALL_TEXT;
  }
  const isError = fact.payload.result === "error";
  return [toolResultFrame(host.sessionId, { call, text, isError }, { uuid: host.nextUuid() })];
}

/** What the model had said by the turn's end: its reply, or as much of one as a Stop let it write. */
function saidIn({ status, reply, detail }: CorePayloads["turnEnded"]): string {
  if (status === "interrupted") {
    return detail ?? "";
  }
  if (status === "succeeded") {
    return reply ?? "";
  }
  return "";
}

function handleTurnEndedFact(
  host: DesktopFactHost,
  fact: Extract<CoreFact, { readonly name: "turnEnded" }>,
): string[] {
  const frames: string[] = [];
  const said = saidIn(fact.payload);
  let userMessageUuid = fact.payload.opener ?? undefined;
  if (userMessageUuid !== undefined && host.answeredInputs.has(userMessageUuid)) {
    userMessageUuid = undefined;
  }
  if (said.length > 0) {
    frames.push(assistantTextFrame(host.sessionId, said, { uuid: host.nextUuid(), model: host.model }));
  }
  frames.push(
    turnResultFrame({
      sessionId: host.sessionId,
      uuid: host.nextUuid(),
      userMessageUuid,
      status: fact.payload.status,
      reply: fact.payload.reply,
      detail: fact.payload.detail,
      isToolCut: host.isToolCut,
      tokens: host.tokens,
      spendUsd: host.spendUsd,
      contextTokens: host.contextTokens,
    }),
  );
  host.activeTurn = undefined;
  for (const [uuid, { isInTurn }] of host.pendingInputs) {
    if (isInTurn) {
      host.pendingInputs.delete(uuid);
    }
  }
  frames.push(sessionStateFrame(host.sessionId, "idle", { uuid: host.nextUuid() }));
  return frames;
}

function handlePromptFact(
  host: DesktopFactHost,
  fact: Extract<CoreFact, { readonly name: "promptOpened" | "promptSettled" }>,
): string[] {
  // A replacement may reuse a native ID. Only the card the client actually saw may answer.
  const requestId = JSON.stringify([
    fact.generation,
    fact.payload.prompt,
    fact.payload.native,
    fact.payload.call,
  ]);
  if (fact.name === "promptOpened") {
    const { prompt, native, call, kind, tool, title, callFingerprint } = fact.payload;
    const input = cardInputOf(fact.payload);
    const frames: string[] = [];
    if (host.openCards.size === 0) {
      frames.push(sessionStateFrame(host.sessionId, "requires_action", { uuid: host.nextUuid() }));
    }
    host.openCards.set(requestId, {
      prompt,
      native,
      call,
      kind,
      ...(tool !== undefined && { tool }),
      ...(title !== undefined && { title }),
      input,
      ...(callFingerprint !== undefined && { callFingerprint }),
    });
    frames.push(canUseToolFrame({ requestId, toolUseId: call, kind, tool, input }));
    return frames;
  }
  const { outcome } = fact.payload;
  const wasOpen = host.openCards.delete(requestId);
  const frames: string[] = [];
  if (wasOpen && (outcome === "withdrawn" || outcome === "lost")) {
    frames.push(cancelCardFrame(requestId));
  }
  if (host.openCards.size === 0) {
    let nextState: "running" | "idle" = "idle";
    if (host.activeTurn !== undefined) {
      nextState = "running";
    }
    frames.push(sessionStateFrame(host.sessionId, nextState, { uuid: host.nextUuid() }));
  }
  return frames;
}

function handleDesktopCoreFact(host: DesktopFactHost, fact: CoreFact): string[] {
  switch (fact.name) {
    case "input":
      return handleInputFact(host, fact);
    case "turnOpened":
      return handleTurnOpenedFact(host, fact);
    case "toolStarted":
    case "toolEnded":
      return handleToolFact(host, fact);
    case "turnEnded":
      return handleTurnEndedFact(host, fact);
    case "promptOpened":
    case "promptSettled":
      return handlePromptFact(host, fact);
    case "taskStarted":
    case "taskEnded":
      return handleTaskFact(host, fact);
    case "usage":
      if (fact.payload.measurement === "context") {
        host.contextTokens = fact.payload.quantity;
      } else if (fact.payload.measurement === "tokens") {
        host.tokens += fact.payload.quantity;
      } else if (fact.payload.measurement === "spend") {
        host.spendUsd = fact.payload.quantity;
      }
      return [];
    default:
      return [];
  }
}

export { handleDesktopCoreFact };
