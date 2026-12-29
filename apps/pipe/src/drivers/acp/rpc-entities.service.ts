import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { JsonRecord } from "../../acp/acp.types.ts";
import { permissionOutcomeOf } from "../../acp/acp-control.policy.ts";
import type { DriverAction } from "../pipe-adapter.types.ts";
import { framed } from "../pipe-lines.policy.ts";
import type { Conversation } from "./rpc-turns.service.ts";

type Kind = "permission" | "question";
interface ConnectionOptions {
  owner: string;
  cwd: string;
}
interface Card {
  identity: { prompt: string; native: string; call: string; kind: Kind };
  callFingerprint: string;
  id: string;
  wire: string | number;
  result(payload: Fields): Fields | undefined;
}
/** What a request is answered with once the person stopped its turn. */
const CANCELLED: Readonly<Record<Kind, Fields>> = {
  permission: permissionOutcomeOf(undefined),
  question: { action: "cancel" },
};
function rpcToolAndTitleOf(
  kind: Kind,
  params: JsonRecord,
  toolCall: Fields | undefined,
): { readonly tool?: string; readonly title?: string } {
  let tool: string | undefined;
  if (isName(toolCall?.kind)) {
    tool = toolCall.kind;
  } else if (kind === "question") {
    tool = "AskUserQuestion";
  }
  let title = tool;
  if (isName(toolCall?.title)) {
    ({ title } = toolCall);
  } else if (isName(params.message)) {
    title = params.message;
  }
  return {
    ...(tool !== undefined && { tool }),
    ...(title !== undefined && { title }),
  };
}
function rpcPromptDetailsOf(
  kind: Kind,
  call: string,
  options: { readonly params: JsonRecord },
): {
  readonly tool?: string;
  readonly title?: string;
  readonly input: Fields;
  readonly callFingerprint: string;
} {
  const { params } = options;
  let toolCall: Fields | undefined;
  if (isObject(params.toolCall)) {
    ({ toolCall } = params);
  }
  let input: Fields = structuredClone(params);
  if (isObject(toolCall?.rawInput)) {
    input = structuredClone(toolCall.rawInput);
  } else if (isObject(toolCall?.input)) {
    input = structuredClone(toolCall.input);
  }
  const callFingerprint = Bun.CryptoHasher.hash("sha256", JSON.stringify([kind, call, params]), "hex");
  return {
    ...rpcToolAndTitleOf(kind, params, toolCall),
    input,
    callFingerprint,
  };
}
function nativeOf(value: unknown): string | undefined {
  if (isName(value) || Number.isSafeInteger(value)) {
    return String(value);
  }
  return undefined;
}
class Entities {
  readonly cards = new Map<string, Card>();
  readonly events: Conversation;
  readonly options: ConnectionOptions;
  sequence = 0;
  constructor(events: Conversation, options: ConnectionOptions) {
    this.events = events;
    this.options = options;
  }
  key(kind: string): string {
    this.sequence += 1;
    return `${this.events.source.generation}:${kind}:${this.sequence}`;
  }
  /** A request that names no tool call of its own is known by its prompt. */
  ask(
    wire: unknown,
    toolCall: unknown,
    request: { kind: Kind; params: JsonRecord },
    result: Card["result"],
  ): void {
    const { kind, params } = request;
    const native = nativeOf(wire);
    if (native === undefined || (typeof wire !== "number" && typeof wire !== "string")) {
      return;
    }
    if (this.cards.has(native)) {
      throw new Error("ambiguous live request");
    }
    const prompt = this.key("prompt");
    let call = prompt;
    if (isName(toolCall)) {
      call = toolCall;
    }
    const identity = { native, call, kind, prompt };
    const details = rpcPromptDetailsOf(kind, call, { params });
    const id = this.events.emit(
      "promptOpened",
      {
        ...identity,
        ...details,
        owner: this.options.owner,
        params: structuredClone(params),
      },
      this.events.parents,
    );
    this.cards.set(native, {
      identity,
      callFingerprint: details.callFingerprint,
      wire,
      id,
      result,
    });
  }
  settle(card: Card, fields: Fields): void {
    this.cards.delete(card.identity.native);
    this.events.emit("promptSettled", { ...card.identity, ...fields }, [card.id]);
  }
  clear(outcome: "lost" | "withdrawn"): void {
    for (const card of this.cards.values()) {
      this.settle(card, { outcome });
    }
  }
  /** Answers every open request as cancelled. */
  cancel(): string[] {
    return Array.from(this.cards.values(), (card) => {
      this.settle(card, { outcome: "withdrawn" });
      return framed({ jsonrpc: "2.0", id: card.wire, result: CANCELLED[card.identity.kind] });
    });
  }
  answer(action: DriverAction): string | undefined {
    const { payload, name } = action;
    if (!isName(payload.native)) {
      return undefined;
    }
    const card = this.cards.get(payload.native);
    if (
      card === undefined ||
      card.identity.call !== payload.call ||
      card.identity.prompt !== payload.prompt ||
      (payload.callFingerprint !== undefined && payload.callFingerprint !== card.callFingerprint) ||
      card.identity.kind !== name ||
      (payload.kind !== undefined && payload.kind !== name)
    ) {
      return undefined;
    }
    return this.answerCard(card, action);
  }
  answerCard(card: Card, action: DriverAction): string | undefined {
    const { actor, payload, name } = action;
    if (actor !== this.options.owner) {
      return undefined;
    }
    let outcome = "answered";
    if (name === "permission") {
      if (payload.decision !== "allow" && payload.decision !== "deny") {
        return undefined;
      }
      outcome = "denied";
      if (payload.decision === "allow") {
        outcome = "allowed";
      }
    }
    const result = card.result(payload);
    if (result === undefined) {
      return undefined;
    }
    const line = framed({ jsonrpc: "2.0", id: card.wire, result });
    if (name === "question" && payload.decision === "deny") {
      // Nobody answers a question they decline.
      this.settle(card, { outcome: "withdrawn" });
    } else {
      this.settle(card, { actor, outcome });
    }
    return line;
  }
  retire(): void {
    this.clear("lost");
  }
}

export type { ConnectionOptions };
export { Entities };
