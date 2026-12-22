import type { CoreFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { TranslatorAction, TranslatorOutput } from "@seatd/protocol/pipe-translators.types";
import { cardOutcomeOf, permissionInputKey } from "../acp/acp-card-decision.policy.ts";
import { isJsonRecord } from "../acp/acp-json.policy.ts";
import {
  cancelCardFrame,
  canUseToolFrame,
  noticeFrame,
  sessionStateFrame,
} from "./desktop-translator.policy.ts";
import type { DesktopHost, OpenPromptCard } from "./desktop-translator.types.ts";
import { emptyTranslatorOutput, wireObject } from "./translator-wire.policy.ts";

/* The cards the program asks the person, and what an answer to one lets it do. */

type PromptFact = Extract<CoreFact, { readonly name: "promptOpened" | "promptSettled" }>;
type OpenedPrompt = Extract<CoreFact, { readonly name: "promptOpened" }>["payload"];

/** A replacement may reuse a native ID. Only the card the client actually saw may answer. */
function requestIdOf({ generation, payload }: PromptFact): string {
  return JSON.stringify([generation, payload.prompt, payload.native, payload.call]);
}

function answerAction(
  host: DesktopHost,
  card: Omit<OpenPromptCard, "input">,
  answer: Fields,
): TranslatorAction {
  const { native, prompt, call, callFingerprint, kind } = card;
  return host.makeAction(host.nextActionId(kind), kind, {
    payload: {
      native,
      prompt,
      call,
      ...(callFingerprint !== undefined && { callFingerprint }),
      ...answer,
    },
    target: { kind: "prompt", id: prompt },
  });
}

/**
 * A call that came without its input. Nobody can approve what a card cannot show, so it is refused here and the
 * transcript says why: an adapter gives a call's input for it to run.
 */
function refusedUnseen(host: DesktopHost, prompt: OpenedPrompt): TranslatorOutput {
  const name = prompt.title ?? prompt.tool ?? prompt.call;
  const text = `Refused "${name}": the program did not say what it would run.`;
  const frames = [noticeFrame(host.sessionId, text, { uuid: host.nextUuid() })];
  if (!host.hasAction("permission")) {
    return { frames, actions: [] };
  }
  return { frames, actions: [answerAction(host, prompt, { decision: "deny" })] };
}

function openCard(host: DesktopHost, requestId: string, payload: OpenedPrompt): TranslatorOutput {
  if (host.openCards.has(requestId)) {
    return emptyTranslatorOutput();
  }
  const { prompt, native, call, kind, tool, title, callFingerprint } = payload;
  let { input } = payload;
  if (input === undefined) {
    if (kind === "permission") {
      return refusedUnseen(host, payload);
    }
    input = wireObject([
      ["prompt", prompt],
      ["title", title],
    ]);
  }
  const frames: string[] = [];
  if (!host.isAwaitingPerson) {
    host.isAwaitingPerson = true;
    frames.push(sessionStateFrame(host.sessionId, "requires_action", { uuid: host.nextUuid() }));
  }
  host.openCards.set(requestId, { prompt, native, call, kind, input, callFingerprint });
  frames.push(canUseToolFrame({ requestId, toolUseId: call, kind, tool, title, input }));
  return { frames, actions: [] };
}

function handlePromptFact(host: DesktopHost, fact: PromptFact): TranslatorOutput {
  const requestId = requestIdOf(fact);
  if (fact.name === "promptOpened") {
    return openCard(host, requestId, fact.payload);
  }
  const { outcome } = fact.payload;
  const wasOpen = host.openCards.delete(requestId);
  const frames: string[] = [];
  if (wasOpen && (outcome === "withdrawn" || outcome === "lost")) {
    frames.push(cancelCardFrame(requestId));
  }
  if (host.isAwaitingPerson && host.openCards.size === 0) {
    host.isAwaitingPerson = false;
    let nextState: "running" | "idle" = "idle";
    if (host.activeTurn !== undefined) {
      nextState = "running";
    }
    frames.push(sessionStateFrame(host.sessionId, nextState, { uuid: host.nextUuid() }));
  }
  return { frames, actions: [] };
}

/** Only Desktop's approval of exactly the call the card showed lets it run. Every other answer refuses it. */
function decisionOf(card: OpenPromptCard, response: Fields): "allow" | "deny" {
  if (!(isJsonRecord(response) && isJsonRecord(card.input))) {
    return "deny";
  }
  const shown = { inputKey: permissionInputKey(card.input), toolUseId: card.call };
  if (cardOutcomeOf(response, shown).kind === "approved") {
    return "allow";
  }
  return "deny";
}

function answersIn(response: Fields): Fields {
  let source: Fields = {};
  if (isObject(response.response)) {
    source = response.response;
  }
  if (isObject(source.updatedInput)) {
    source = source.updatedInput;
  }
  if (isObject(source.answers)) {
    return source.answers;
  }
  return {};
}

function handleDesktopControlResponse(host: DesktopHost, record: Fields): TranslatorOutput {
  const { response } = record;
  if (!(isObject(response) && isName(response.request_id))) {
    return emptyTranslatorOutput();
  }
  const card = host.openCards.get(response.request_id);
  if (card === undefined) {
    return emptyTranslatorOutput();
  }
  host.openCards.delete(response.request_id);
  if (card.kind === "question") {
    return { frames: [], actions: [answerAction(host, card, { answers: answersIn(response) })] };
  }
  return { frames: [], actions: [answerAction(host, card, { decision: decisionOf(card, response) })] };
}

export { handleDesktopControlResponse, handlePromptFact };
