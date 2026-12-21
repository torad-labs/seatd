import type { CorePayloads, EvidenceKind, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { JsonRecord } from "../../acp/acp.types.ts";
import type { DriverAction } from "../pipe-adapter.types.ts";
import { framed } from "../pipe-lines.policy.ts";
import type { Conversation } from "./rpc-turns.service.ts";

type Kind = "permission" | "question";
interface Grant {
  delegate: string;
  capability: string;
}
interface ConnectionOptions {
  owner: string;
  cwd: string;
  // The capability here is a public grant id. Authentication belongs to the ledger.
  grant?(request: {
    generation: number;
    prompt: string;
    native: string;
    call: string;
    kind: Kind;
    params: JsonRecord;
  }): Grant | undefined;
}
interface Card {
  identity: { prompt: string; native: string; call: string; kind: Kind };
  callFingerprint: string;
  grant: Grant | undefined;
  id: string;
  wire: string | number;
  result(payload: Fields): Fields | undefined;
}
function rpcToolAndTitleOf(
  kind: Kind,
  params: JsonRecord,
  toolCall: Fields | undefined,
): { readonly tool?: string; readonly title?: string } {
  let tool: string | undefined;
  if (isName(toolCall?.kind)) {
    tool = toolCall.kind;
  } else if (isName(params.tool)) {
    ({ tool } = params);
  } else if (kind === "question") {
    tool = "AskUserQuestion";
  } else if (isName(params.command)) {
    tool = "Bash";
  }
  let title = tool;
  if (isName(toolCall?.title)) {
    ({ title } = toolCall);
  } else if (isName(params.message)) {
    title = params.message;
  } else if (isName(params.command)) {
    title = params.command;
  } else if (isName(params.reason)) {
    title = params.reason;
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
  } else if (isObject(params.input)) {
    input = structuredClone(params.input);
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
  readonly tasks = new Map<string, { task: string; id: string; evidence: EvidenceKind }>();
  readonly events: Conversation;
  readonly options: ConnectionOptions;
  sequence = 0;
  hasLost = false;
  constructor(events: Conversation, options: ConnectionOptions) {
    this.events = events;
    this.options = options;
  }
  key(kind: string): string {
    this.sequence += 1;
    return `${this.events.source.generation}:${kind}:${this.sequence}`;
  }
  ask(
    wire: unknown,
    call: unknown,
    request: { kind: Kind; params: JsonRecord },
    result: Card["result"],
  ): void {
    const { kind, params } = request;
    const native = nativeOf(wire);
    if (native === undefined || !isName(call) || (typeof wire !== "number" && typeof wire !== "string")) {
      return;
    }
    if (this.cards.has(native)) {
      throw new Error("ambiguous live request");
    }
    const identity = { native, call, kind, prompt: this.key("prompt") };
    const details = rpcPromptDetailsOf(kind, call, { params });
    const grant = this.options.grant?.({
      ...identity,
      generation: this.events.source.generation,
      params: structuredClone(params),
    });
    const id = this.events.emit(
      "promptOpened",
      {
        ...identity,
        ...details,
        ...grant,
        owner: this.options.owner,
        params: structuredClone(params),
      },
      this.events.parents,
    );
    this.cards.set(native, {
      identity,
      callFingerprint: details.callFingerprint,
      wire,
      grant,
      id,
      result,
    });
  }
  settle(card: Card, fields: Fields): void {
    this.cards.delete(card.identity.native);
    this.events.emit("promptSettled", { ...card.identity, ...fields }, [card.id]);
  }
  withdraw(wire: unknown): void {
    const card = this.cards.get(nativeOf(wire) ?? "");
    if (card !== undefined && card.wire === wire) {
      this.settle(card, { outcome: "withdrawn" });
    }
  }
  clear(outcome: "lost" | "withdrawn"): void {
    for (const card of this.cards.values()) {
      this.settle(card, { outcome });
    }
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
    let credentials: Fields = { actor };
    if (actor !== this.options.owner) {
      if (card.grant?.delegate !== actor || card.grant.capability !== payload.capability) {
        return undefined;
      }
      credentials = { actor, capability: card.grant.capability };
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
    this.settle(card, { ...credentials, outcome });
    return line;
  }
  start(
    native: string,
    kind: "background" | "subagent",
    parent = this.events.active?.turn ?? this.options.owner,
    evidence: EvidenceKind = "protocol",
  ): void {
    if (this.tasks.has(native)) {
      return;
    }
    const task = this.key("task");
    const id = this.events.emit(
      "taskStarted",
      { task, native, kind, parent, owner: this.options.owner },
      this.events.parents,
      evidence,
    );
    this.tasks.set(native, { task, id, evidence });
  }
  end(
    native: string,
    status: CorePayloads["taskEnded"]["status"],
    evidence: EvidenceKind = "protocol",
  ): void {
    const start = this.tasks.get(native);
    if (start === undefined || (start.evidence === "protocol" && evidence === "transcript")) {
      return;
    }
    this.tasks.delete(native);
    this.hasLost ||= status === "lost";
    this.events.emit("taskEnded", { task: start.task, status }, [start.id], evidence);
  }
  retire(): void {
    this.clear("lost");
    for (const name of this.tasks.keys()) {
      this.end(name, "lost", "inferred");
    }
  }
}

export type { ConnectionOptions };
export { Entities };
