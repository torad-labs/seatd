import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { JsonRecord } from "../../acp/acp.types.ts";
import { contextSizeOf } from "../../acp/acp-context-usage.policy.ts";
import { toolResultTextOf, usageOfSessionUpdate } from "../../acp/acp-control.policy.ts";
import { recordField, stringField } from "../../acp/acp-json.policy.ts";
import { sessionNoticeOf } from "../../acp/acp-notifications.policy.ts";
import { ClaudeSessionFacts } from "../claude-session-facts.service.ts";
import type { Session } from "./rpc-session.service.ts";

/** How a finished call went, by the status ACP gives it. A call with any other status is still running. */
const RESULTS: ReadonlyMap<unknown, "ok" | "error"> = new Map([
  ["completed", "ok"],
  ["failed", "error"],
]);

/** What an ACP agent says of its session while a turn runs, as facts. */
class AcpObservations {
  readonly host: Session;
  /** The fact that started each call still running, by the call's id. */
  readonly running = new Map<string, string>();
  readonly session: ClaudeSessionFacts;
  constructor(host: Session) {
    this.host = host;
    this.session = new ClaudeSessionFacts(host.events.source);
  }
  update(update: JsonRecord): void {
    const { events } = this.host;
    const kind = update.sessionUpdate;
    if (kind === "usage_update") {
      const { usage } = usageOfSessionUpdate(update);
      if (usage !== undefined) {
        this.host.usage(contextSizeOf(usage), "snapshot", "usage_update");
      }
    }
    if (kind === "plan" || kind === "current_mode_update" || kind === "config_option_update") {
      events.facts.push(...this.session.system(sessionNoticeOf(update) ?? {}, events.active?.turn));
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      this.tool(update);
    }
    if (kind === "agent_message_chunk") {
      const text = stringField(recordField(update, "content"), "text");
      if (text !== undefined) {
        this.speaking();
        events.trace.turnOutput(events, { kind: "text", text });
      }
    }
  }
  /**
   * The agent speaks or works. One prompt runs at a time, so the one it was sent has been read; without one, the
   * agent opened a turn of its own.
   */
  speaking(): void {
    const { events } = this.host;
    if (events.active === undefined) {
      events.trace.openTurn(events, null);
    }
    for (const input of [...events.unread]) {
      events.confirm(input);
    }
  }
  tool(update: JsonRecord): void {
    const { events } = this.host;
    const { toolCallId: call, title, rawInput: input } = update;
    if (!isName(call)) {
      return;
    }
    if (update.sessionUpdate === "tool_call" && !this.running.has(call)) {
      this.speaking();
      events.trace.turnOutput(events, { kind: "call" });
      const payload = {
        call,
        tool: stringField(update, "kind") ?? "other",
        turn: events.active?.turn ?? null,
        ...(isName(title) && { title }),
        ...(isObject(input) && { input }),
      };
      this.running.set(call, events.emit("toolStarted", payload, events.parents));
    }
    const result = RESULTS.get(update.status);
    if (result !== undefined) {
      this.ended(call, result, toolResultTextOf(update));
    }
  }
  /** The turn is over, so a call that has not ended will not. */
  lost(): void {
    for (const call of [...this.running.keys()]) {
      this.ended(call, "lost");
    }
  }
  ended(call: string, result: "ok" | "error" | "lost", output?: string): void {
    const start = this.running.get(call);
    if (start === undefined) {
      return;
    }
    this.running.delete(call);
    this.host.events.emit("toolEnded", { call, result, ...(output !== undefined && { output }) }, [start]);
  }
}

export { AcpObservations };
