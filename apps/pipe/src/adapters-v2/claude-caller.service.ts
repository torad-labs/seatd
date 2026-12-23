import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { ClaudeRequests } from "./claude-requests.service.ts";
import { contextOf } from "./claude-usage.policy.ts";
import type { ClaudeUsage } from "./claude-usage.service.ts";
import type { Evidence } from "./pipe-evidence.service.ts";

/** What the adapter keeps that a caller's own lines bear on. */
interface Heard {
  readonly source: Evidence;
  readonly requests: ClaudeRequests;
  readonly usage: ClaudeUsage;
  /** Inputs on their way, each with the fact that said so. */
  readonly pending: Map<string, string>;
  /** Requests to stop the turn. */
  readonly interrupts: Set<string>;
}

/**
 * What another program that drives this one writes to it, read as it goes by (Claude Desktop does so). Its answers
 * settle prompts, and what it asked for is known when the program's reply comes.
 */
class ClaudeCaller {
  readonly heard: Heard;
  /** Messages it asked to have back, by the request that did. */
  readonly withdrawals = new Map<string, string>();
  readonly measures = new Set<string>();
  constructor(heard: Heard) {
    this.heard = heard;
  }
  said(frame: Fields, isTurnOpen: boolean): AdapterFact[] {
    if (frame.type === "control_response") {
      return this.heard.requests.reserve(frame.response)?.(true) ?? [];
    }
    const { request, request_id: id } = frame;
    if (frame.type !== "control_request" || !isObject(request) || !isName(id)) {
      return [];
    }
    if (request.subtype === "cancel_async_message" && isName(request.message_uuid)) {
      this.withdrawals.set(id, request.message_uuid);
    } else if (request.subtype === "get_context_usage") {
      this.measures.add(id);
    } else if (request.subtype === "interrupt" && isTurnOpen) {
      this.heard.interrupts.add(id);
    }
    return [];
  }
  /** The program's reply to something the caller asked. */
  replied(
    response: unknown,
    turn: { readonly turn: string; readonly id: string } | undefined,
  ): AdapterFact[] {
    if (!(isObject(response) && isName(response.request_id))) {
      return [];
    }
    const { request_id: id } = response;
    if (this.measures.delete(id)) {
      const tokens = contextOf(response);
      if (tokens === undefined) {
        return [];
      }
      return [this.heard.usage.context(tokens, turn, "get_context_usage")];
    }
    const input = this.withdrawals.get(id);
    this.withdrawals.delete(id);
    return this.withdrawn(input, response);
  }
  withdrawn(input: string | undefined, { subtype, response }: Fields): AdapterFact[] {
    if (input === undefined || subtype !== "success" || !isObject(response) || response.cancelled !== true) {
      return [];
    }
    const { pending, source } = this.heard;
    const sent = pending.get(input);
    if (sent === undefined || (response.message_uuid ?? input) !== input) {
      return [];
    }
    pending.delete(input);
    return [source.fact("input", { input, status: "withdrawn" }, { parents: [sent] })];
  }
}

export { ClaudeCaller };
