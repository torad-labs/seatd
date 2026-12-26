import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { PromptOpenedFact, PromptSettledFact } from "../../acp/acp-interaction.types.ts";
import { drawnCallOf } from "../../acp/acp-interaction-calls.policy.ts";
import type { Conversation } from "../acp/rpc-turns.service.ts";
import type { DriverAction } from "../pipe-adapter.types.ts";
import { DESKTOP_CATALOG } from "./agy-catalog.policy.ts";

interface Card {
  readonly identity: {
    readonly prompt: string;
    readonly native: string;
    readonly call: string;
    readonly kind: "permission" | "question";
  };
  readonly input: Fields;
  readonly callFingerprint: string;
  /** The fact that opened it. */
  readonly id: string;
  /** Who answered it, from then on: the program settles it on that answer, or not at all. */
  actor: string | undefined;
}

function answersIn(payload: Fields): Fields | undefined {
  if (!isObject(payload.answers)) {
    return undefined;
  }
  if (payload.decision === "deny") {
    return { decision: "deny", answers: {} };
  }
  if (payload.decision !== undefined && payload.decision !== "allow") {
    return undefined;
  }
  return {
    answers: payload.answers,
    ...(isObject(payload.annotations) && { annotations: payload.annotations }),
    ...(typeof payload.response === "string" && { response: payload.response }),
  };
}

/** Only the Desktop that serves a tool may put its own arguments in a call of it (`acp-card-decision.policy.ts`). */
function decisionIn(payload: Fields, isDesktops: boolean): Fields | undefined {
  if (payload.decision === "deny") {
    return { decision: "deny", ...(isObject(payload.refusal) && { refusal: payload.refusal }) };
  }
  if (payload.decision === "allow") {
    return {
      decision: "allow",
      ...(isDesktops && isObject(payload.updatedInput) && { input: payload.updatedInput }),
    };
  }
  return undefined;
}

/** What the person is asked. An answer reaches the program only for the card it was given for, and once. */
class AgyCards {
  readonly turns: Conversation;
  readonly owner: string;
  /** Each open card by the bridge's own id for it. */
  readonly #open = new Map<string, Card>();
  constructor(turns: Conversation, owner: string) {
    this.turns = turns;
    this.owner = owner;
  }

  open(fact: PromptOpenedFact): void {
    const { native, call, ask: kind, tool, title, input } = fact;
    const identity = { native, call, kind, prompt: `${this.turns.source.generation}:prompt:${fact.prompt}` };
    const callFingerprint = Bun.CryptoHasher.hash("sha256", JSON.stringify([tool, call, input]), "hex");
    const id = this.turns.emit(
      "promptOpened",
      {
        ...identity,
        nativeCall: drawnCallOf(call),
        ...("policy" in fact && isObject(fact.policy) && { policy: fact.policy }),
        tool,
        ...(isName(title) && { title }),
        input,
        callFingerprint,
        owner: this.owner,
      },
      this.turns.parents,
    );
    this.#open.set(fact.prompt, { identity, input, callFingerprint, id, actor: undefined });
  }

  settle({ prompt, outcome }: Pick<PromptSettledFact, "prompt" | "outcome">): void {
    const card = this.#open.get(prompt);
    if (card === undefined) {
      return;
    }
    this.#open.delete(prompt);
    const isAnswer = outcome !== "withdrawn" && outcome !== "lost";
    let settled: Fields = { outcome };
    if (isAnswer && card.identity.kind === "question" && outcome !== "answered") {
      // Nobody answers a question they decline.
      settled = { outcome: "withdrawn" };
    } else if (isAnswer) {
      settled = { outcome, actor: card.actor ?? this.owner };
    }
    this.turns.emit("promptSettled", { ...card.identity, ...settled }, [card.id]);
  }

  lose(): void {
    for (const prompt of [...this.#open.keys()]) {
      this.settle({ prompt, outcome: "lost" });
    }
  }

  /** What the bridge is told of an answer; none for an answer to a card that is not open, or not that card. */
  answer({ name, actor, payload }: DriverAction): Fields | undefined {
    const [prompt, card] =
      [...this.#open].find(([, { identity }]) => identity.prompt === payload.prompt) ?? [];
    if (
      card === undefined ||
      card.actor !== undefined ||
      payload.native !== card.identity.native ||
      payload.call !== card.identity.call ||
      name !== card.identity.kind ||
      (payload.callFingerprint !== undefined && payload.callFingerprint !== card.callFingerprint)
    ) {
      return undefined;
    }
    let decided = answersIn(payload);
    if (name !== "question") {
      decided = decisionIn(payload, this.turns.source.catalog === DESKTOP_CATALOG);
    }
    if (decided === undefined) {
      return undefined;
    }
    card.actor = actor;
    return { prompt, call: card.identity.call, input: card.input, ...decided };
  }
}

export { AgyCards };
