import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { callFingerprintOf } from "./claude-call-fingerprint.policy.ts";
import { accepted, refused } from "./pipe-adapter.service.ts";
import type { DriverAction, DriverResult } from "./pipe-adapter.types.ts";
import type { Evidence } from "./pipe-evidence.service.ts";
import { framed } from "./pipe-lines.policy.ts";

interface Request {
  prompt: string;
  native: string;
  call: string;
  kind: string;
}
interface Card {
  writing?: { fallback?: "withdrawn" | "lost" } | undefined;
  identity: Request;
  input: Fields;
  callFingerprint: string;
  /** A connector's own question, which is answered as an elicitation and not as a call. */
  isElicitation: boolean;
  id: string;
  /** Asked by the turn, and so over with it. A subagent may go on, and what is asked between turns waits. */
  isTurns: boolean;
}
/** What the program asks: leave for a call, answers to its questions, or a connector's own question. */
function askedOf(request: Fields): { readonly kind: string; readonly input: Fields } | undefined {
  if (request.subtype === "elicitation" && isName(request.message)) {
    const { subtype: _subtype, ...input } = request;
    // One with nothing to fill in is only allowed or not.
    const schema = request.requested_schema;
    if (isObject(schema) && isObject(schema.properties) && Object.keys(schema.properties).length > 0) {
      return { kind: "question", input };
    }
    return { kind: "permission", input };
  }
  if (request.subtype !== "can_use_tool" || !isName(request.tool_name) || !isObject(request.input)) {
    return undefined;
  }
  if (request.tool_name === "AskUserQuestion") {
    return { kind: "question", input: request.input };
  }
  return { kind: "permission", input: request.input };
}
function promptDetailsOf(request: Fields): {
  readonly agent?: string;
  readonly tool?: string;
  readonly title?: string;
  readonly callFingerprint: string;
  readonly secretAnswers?: readonly unknown[];
  readonly isBetweenTurns?: true;
} {
  let tool: string | undefined;
  if (isName(request.tool_name)) {
    tool = request.tool_name;
  }
  let input: Fields = {};
  if (isObject(request.input)) {
    ({ input } = request);
  }
  let title = tool;
  if (isName(request.message)) {
    title = request.message;
  }
  if (tool !== undefined && isName(input.command)) {
    title = `${tool}: ${input.command}`;
  } else if (tool !== undefined && isName(input.description)) {
    title = `${tool}: ${input.description}`;
  }
  const { tool_use_id: call, message, requested_schema: form } = request;
  const callFingerprint = callFingerprintOf({ tool, call, input, message, form });
  return {
    ...(isName(request.agent_id) && { agent: request.agent_id }),
    ...(tool !== undefined && { tool }),
    ...(title !== undefined && { title }),
    callFingerprint,
    ...(request.is_between_turns === true && { isBetweenTurns: true }),
    ...(Array.isArray(request.secret_fields) && { secretAnswers: request.secret_fields }),
  };
}
/** A person's message, as the program reads one. */
function messageLine(id: string, content: unknown): string {
  return framed({
    type: "user",
    uuid: id,
    message: { role: "user", content },
    ...Object.fromEntries([["parent_tool_use_id", null]]),
  });
}
function elicitationAnswerOf(card: Card, payload: Fields): Fields | undefined {
  if (payload.decision === "deny") {
    return { action: "decline" };
  }
  if (card.identity.kind === "question") {
    if (!isObject(payload.answers)) {
      return undefined;
    }
    return { action: "accept", content: payload.answers };
  }
  if (payload.decision === "allow") {
    return { action: "accept" };
  }
  return undefined;
}
function answerOf(card: Card, payload: Fields): Fields | undefined {
  if (card.isElicitation) {
    return elicitationAnswerOf(card, payload);
  }
  const tool = Object.fromEntries([["toolUseID", card.identity.call]]);
  if (card.identity.kind === "question") {
    if (payload.decision === "deny") {
      return { ...tool, behavior: "deny", message: "Declined to answer" };
    }
    if (!isObject(payload.answers)) {
      return undefined;
    }
    return { ...tool, behavior: "allow", updatedInput: { ...card.input, answers: payload.answers } };
  }
  if (payload.decision === "deny") {
    return { ...tool, behavior: "deny", message: "Permission denied" };
  }
  if (payload.decision === "allow") {
    return { ...tool, behavior: "allow", updatedInput: card.input };
  }
  return undefined;
}
/** What an answer on the program's wire comes to. Nobody answers a question they decline, so it is withdrawn. */
function outcomeOf({ identity }: Card, reply: Fields): "allowed" | "answered" | "denied" | "withdrawn" {
  const isGiven = reply.behavior === "allow" || reply.action === "accept";
  if (identity.kind === "question") {
    if (isGiven) {
      return "answered";
    }
    return "withdrawn";
  }
  if (isGiven) {
    return "allowed";
  }
  return "denied";
}
class ClaudeRequests {
  readonly cards = new Map<string, Card>();
  // Cancellation carries only the native id, even after a request settles.
  readonly issued = new Set<string>();
  readonly source: Evidence;
  readonly owner: string;
  sequence = 0;
  constructor(source: Evidence, owner: string) {
    this.source = source;
    this.owner = owner;
  }
  open(frame: Fields, parents: string[]): AdapterFact[] {
    const { request, request_id: native } = frame;
    if (!(isName(native) && isObject(request))) {
      return [];
    }
    const asked = askedOf(request);
    if (asked === undefined) {
      return [];
    }
    if (this.issued.has(native)) {
      throw new Error("ambiguous reused request id");
    }
    this.issued.add(native);
    this.sequence += 1;
    let call = native;
    if (isName(request.tool_use_id)) {
      call = request.tool_use_id;
    }
    const identity = {
      native,
      kind: asked.kind,
      call,
      prompt: `${this.source.generation}:prompt:${this.sequence}`,
    };
    const details = promptDetailsOf(request);
    const clonedInput = structuredClone(asked.input);
    const fact = this.source.fact(
      "promptOpened",
      { ...identity, ...details, input: clonedInput, owner: this.owner },
      { parents },
    );
    this.cards.set(native, {
      identity,
      input: clonedInput,
      callFingerprint: details.callFingerprint,
      isElicitation: request.subtype === "elicitation",
      id: fact.id,
      isTurns: details.agent === undefined && details.isBetweenTurns === undefined,
    });
    return [fact];
  }
  settle(card: Card, settlement: Fields): AdapterFact {
    this.cards.delete(card.identity.native);
    return this.source.fact("promptSettled", { ...card.identity, ...settlement }, { parents: [card.id] });
  }
  cancel(native: unknown): AdapterFact[] {
    if (!isName(native)) {
      return [];
    }
    const card = this.cards.get(native);
    if (card === undefined) {
      return [];
    }
    return this.withdraw(card, "withdrawn");
  }
  withdraw(card: Card, outcome: "withdrawn" | "lost"): AdapterFact[] {
    if (card.writing !== undefined) {
      card.writing.fallback ??= outcome;
      return [];
    }
    return [this.settle(card, { outcome })];
  }
  /** The turn ended, and with it what it asked. Anything else waits on, until it is answered or cancelled. */
  endTurn(): AdapterFact[] {
    return [...this.cards.values()]
      .filter((card) => card.isTurns)
      .flatMap((card) => this.withdraw(card, "withdrawn"));
  }
  /** The program is gone, and nothing it asked can be answered. */
  lost(): AdapterFact[] {
    return [...this.cards.values()].flatMap((card) => this.withdraw(card, "lost"));
  }
  // Output may withdraw a card before the OS completes its caller's write. Settle it exactly once, on the
  // result of that write; never make the output reader wait for the input pipe to drain.
  reserve(response: unknown): ((isWritten: boolean) => AdapterFact[]) | undefined {
    if (!(isObject(response) && isName(response.request_id))) {
      return undefined;
    }
    const card = this.cards.get(response.request_id);
    if (card === undefined || card.writing !== undefined) {
      return undefined;
    }
    let outcome = "withdrawn";
    if (response.subtype === "success" && isObject(response.response)) {
      const reply = response.response;
      if (reply.toolUseID !== undefined && reply.toolUseID !== card.identity.call) {
        return undefined;
      }
      outcome = outcomeOf(card, reply);
    }
    const pending: NonNullable<Card["writing"]> = {};
    card.writing = pending;
    return (isWritten: boolean): AdapterFact[] => {
      if (card.writing !== pending || this.cards.get(card.identity.native) !== card) {
        return [];
      }
      card.writing = undefined;
      if (isWritten) {
        return [this.settle(card, { outcome })];
      }
      if (pending.fallback === undefined) {
        return [];
      }
      return this.withdraw(card, pending.fallback);
    };
  }
  answer(action: DriverAction): DriverResult {
    const { payload, actor, name } = action;
    const card = this.cards.get(String(payload.native));
    if (
      card === undefined ||
      card.writing !== undefined ||
      actor !== this.owner ||
      payload.prompt !== card.identity.prompt ||
      payload.call !== card.identity.call ||
      (payload.callFingerprint !== undefined && payload.callFingerprint !== card.callFingerprint) ||
      name !== card.identity.kind
    ) {
      return refused("stale or unauthorized prompt answer");
    }
    const reply = answerOf(card, payload);
    if (reply === undefined) {
      return refused("invalid answer");
    }
    const wire = framed({
      type: "control_response",
      response: {
        subtype: "success",
        ...Object.fromEntries([["request_id", card.identity.native]]),
        response: reply,
      },
    });
    const outcome = outcomeOf(card, reply);
    return accepted([wire], [this.settle(card, { outcome, ...(outcome !== "withdrawn" && { actor }) })]);
  }
}

export { ClaudeRequests, messageLine };
