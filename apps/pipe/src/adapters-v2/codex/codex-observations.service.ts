import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { JsonRecord } from "../../acp/acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "../../acp/acp-json.policy.ts";
import { itemShownOf } from "../../codex/codex-items.policy.ts";
import { requestDecisionOf } from "../../codex/codex-server-requests.policy.ts";
import { codexUsageOf, contextTokensOf } from "../../codex/codex-usage.policy.ts";
import type { Session } from "../acp/rpc-session.service.ts";

function permission(payload: Fields): Fields {
  if (payload.decision === "allow") {
    return { decision: "accept" };
  }
  return { decision: "decline" };
}
function question(params: JsonRecord, payload: Fields): Fields | undefined {
  const { answers } = payload;
  if (!isObject(answers)) {
    return undefined;
  }
  const entries = arrayField(params, "questions");
  if (entries.length === 0 || entries.length !== Object.keys(answers).length) {
    return undefined;
  }
  const result = new Map<string, { answers: string[] }>();
  for (const entry of entries) {
    if (!(isJsonRecord(entry) && isName(entry.id))) {
      return undefined;
    }
    const value = answers[entry.id];
    if (typeof value !== "string" || result.has(entry.id)) {
      return undefined;
    }
    result.set(entry.id, { answers: [value] });
  }
  return { answers: Object.fromEntries(result) };
}
class CodexObservations {
  readonly host: Session;
  readonly totals = new Map<string, number>();
  itemId: string | undefined;
  text = "";
  constructor(host: Session) {
    this.host = host;
  }
  ask(method: string, params: JsonRecord, id: unknown): void {
    if (method === "item/tool/requestUserInput") {
      this.host.entities.ask(id, params.itemId, { kind: "question", params }, (payload) =>
        question(params, payload),
      );
    } else if (requestDecisionOf(method).kind === "ask") {
      this.host.entities.ask(id, params.itemId, { kind: "permission", params }, permission);
    } else {
      this.host.unsupported(id);
    }
  }
  measure(params: JsonRecord): void {
    const { usage } = codexUsageOf(params);
    if (usage !== undefined) {
      this.host.usage(contextTokensOf(usage), "snapshot", "tokenUsage.last");
    }
    const total = recordField(recordField(params, "tokenUsage"), "total")?.totalTokens;
    const scope = this.host.session ?? "";
    if (typeof total === "number" && Number.isSafeInteger(total) && total >= (this.totals.get(scope) ?? 0)) {
      this.totals.set(scope, total);
      this.host.usage(total, "cumulative", "tokenUsage.total");
    }
    this.host.usage(params.seatd_context_tokens, "snapshot", "seatd_context_tokens");
  }
  reset(): void {
    this.itemId = undefined;
    this.text = "";
    this.host.events.trace.restartReply(this.host.events, "");
  }
  delta(params: JsonRecord): void {
    if (typeof params.delta !== "string") {
      return;
    }
    if (isName(params.itemId) && params.itemId !== this.itemId) {
      this.reset();
      this.itemId = params.itemId;
    }
    this.text += params.delta;
    this.host.events.trace.turnOutput(this.host.events, { kind: "text", text: params.delta });
  }
  message(entry: JsonRecord, id: string, isStart: boolean): void {
    if (isStart) {
      this.reset();
      this.itemId = id;
    } else if (typeof entry.text === "string" && (this.itemId === undefined || id === this.itemId)) {
      this.text = entry.text;
      this.host.events.trace.restartReply(this.host.events, this.text);
    }
  }
  entry(entry: JsonRecord, isStart: boolean): void {
    const { id, type } = entry;
    if (!isName(id)) {
      return;
    }
    if (type === "agentMessage") {
      this.message(entry, id, isStart);
      return;
    }
    if (isStart && itemShownOf(entry).kind === "card") {
      this.reset();
    }
    if (type === "collabAgentToolCall") {
      this.agents(entry);
    }
    if (type === "commandExecution" || type === "collabAgentToolCall") {
      const { entities } = this.host;
      if (isStart) {
        let kind: "background" | "subagent" = "background";
        if (type === "collabAgentToolCall") {
          kind = "subagent";
        }
        entities.start(id, kind);
      } else {
        this.finish(id, entry.status);
      }
    }
  }
  agents(entry: JsonRecord): void {
    const states = recordField(entry, "agentsStates") ?? {};
    for (const [thread, state] of Object.entries(states)) {
      const status = stringField(recordField(states, thread), "status");
      if (isJsonRecord(state) && isName(thread)) {
        const name = `thread:${thread}`;
        if (status === "running" || status === "pendingInit") {
          this.host.entities.start(name, "subagent");
        } else {
          this.finish(name, status);
        }
      }
    }
  }
  finish(id: string, status: unknown): void {
    const { entities } = this.host;
    if (status === "completed") {
      entities.end(id, "succeeded");
    }
    if (status === "failed" || status === "errored" || status === "declined") {
      entities.end(id, "failed");
    }
    if (status === "interrupted" || status === "shutdown") {
      entities.end(id, "stopped");
    }
  }
}

export { CodexObservations };
