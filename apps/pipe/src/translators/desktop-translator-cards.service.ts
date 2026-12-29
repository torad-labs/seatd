import type { CoreFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { TranslatorAction, TranslatorOutput } from "@seatd/protocol/pipe-translators.types";
import { cardOutcomeOf } from "../acp/acp-card-decision.policy.ts";
import { canonicalJsonOf, isJsonRecord } from "../acp/acp-json.policy.ts";
import {
  cancelCardFrame,
  canUseToolFrame,
  displayedCallOf,
  noticeFrame,
  toolOwnerOf,
} from "./desktop-translator.policy.ts";
import type { DesktopHost, OpenPromptCard } from "./desktop-translator.types.ts";
import { answerSdk } from "./desktop-translator-notices.service.ts";
import { tellState } from "./desktop-translator-state.service.ts";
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
  card: Omit<OpenPromptCard, "input" | "toolUseId" | "owner">,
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
  if (input === undefined || payload.isClipped === true) {
    if (kind === "permission") {
      return refusedUnseen(host, payload);
    }
    input = wireObject([
      ["prompt", prompt],
      ["title", title],
    ]);
  }
  const toolUseId = displayedCallOf(payload);
  const owner = toolOwnerOf(payload.policy);
  host.openCards.set(requestId, { prompt, native, call, toolUseId, kind, input, callFingerprint, owner });
  const card = canUseToolFrame({ requestId, toolUseId, kind, tool, title, input, policy: payload.policy });
  return { frames: [...tellState(host), card], actions: [] };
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
  frames.push(...tellState(host));
  return { frames, actions: [] };
}

/**
 * Only Desktop's approval of exactly the call the card showed lets it run. Every other answer refuses it. A call of a
 * tool Desktop serves goes on with the arguments Desktop put in it, if any.
 */
function decisionOf(card: OpenPromptCard, response: Fields): Fields {
  if (!(isJsonRecord(response) && isJsonRecord(card.input))) {
    return { decision: "deny" };
  }
  const shown = { inputKey: canonicalJsonOf(card.input), toolUseId: card.toolUseId };
  const outcome = cardOutcomeOf(response, shown, card.owner);
  if (outcome.kind === "approved") {
    return { decision: "allow", ...(outcome.input !== undefined && { updatedInput: outcome.input }) };
  }
  return { decision: "deny", refusal: outcome };
}

/** An answer to another card, a denial, or an error carrying answers is never an approval. */
function answersIn(card: OpenPromptCard, response: Fields): Fields {
  const body = response.response;
  if (
    response.subtype !== "success" ||
    !isObject(body) ||
    body.behavior !== "allow" ||
    (body.toolUseID !== undefined && body.toolUseID !== card.toolUseId) ||
    !isObject(body.updatedInput)
  ) {
    return { decision: "deny", answers: {} };
  }
  const { annotations, response: text } = body.updatedInput;
  let answers: Fields = {};
  if (isObject(body.updatedInput.answers)) {
    ({ answers } = body.updatedInput);
  }
  return {
    answers,
    ...(isObject(annotations) && { annotations }),
    ...(typeof text === "string" && { response: text }),
  };
}

function handleDesktopControlResponse(host: DesktopHost, record: Fields): TranslatorOutput {
  const { response } = record;
  if (!(isObject(response) && isName(response.request_id))) {
    return emptyTranslatorOutput();
  }
  const sdk = answerSdk(host, response.request_id, response);
  if (sdk !== undefined) {
    return { frames: [], actions: [sdk] };
  }
  const card = host.openCards.get(response.request_id);
  if (card === undefined) {
    return emptyTranslatorOutput();
  }
  host.openCards.delete(response.request_id);
  if (card.kind === "question") {
    return { frames: [], actions: [answerAction(host, card, answersIn(card, response))] };
  }
  return { frames: [], actions: [answerAction(host, card, decisionOf(card, response))] };
}

export { handleDesktopControlResponse, handlePromptFact };
