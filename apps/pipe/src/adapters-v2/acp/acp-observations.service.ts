import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { JsonRecord, WakeupTranscriptStep } from "../../acp/acp.types.ts";
import { contextSizeOf } from "../../acp/acp-context-usage.policy.ts";
import { toolResultTextOf, usageOfSessionUpdate } from "../../acp/acp-control.policy.ts";
import { recordField, stringField } from "../../acp/acp-json.policy.ts";
import { createPromptReads, withPromptSent, withRead } from "../../acp/acp-prompt-reads.policy.ts";
import { kindOfCall } from "../../acp/acp-task-lifecycle.policy.ts";
import { toolCardOf } from "../../acp/acp-tool-cards.policy.ts";
import { streamedPastAttempt } from "../../acp/acp-turn-reply.policy.ts";
import { backgroundTaskFromText, parseWakeupStepsFromChunk } from "../../acp/acp-wakeup.policy.ts";
import { wakeupReportOf } from "../../acp/acp-wakeup-message.policy.ts";
import type { ProgramOutput } from "../pipe-adapter.types.ts";
import { Lines } from "../pipe-lines.policy.ts";
import type { Session } from "./rpc-session.service.ts";

class AcpObservations {
  readonly host: Session;
  readonly lines = new Lines();
  reads = createPromptReads();
  text = "";
  readonly plannerState: { hasReply: boolean; hasCancelled: boolean } = {
    hasReply: false,
    hasCancelled: false,
  };
  constructor(host: Session) {
    this.host = host;
  }
  sent(input: string, prompt: JsonRecord[], isSteer: boolean): void {
    if (!isSteer) {
      this.text = "";
      this.plannerState.hasCancelled = false;
      this.plannerState.hasReply = false;
    }
    this.reads = withPromptSent(this.reads, input, prompt);
  }
  transcript(output: ProgramOutput): void {
    for (const line of this.lines.push(output.chunk, output.isFinal)) {
      for (const step of parseWakeupStepsFromChunk(line)) {
        this.step(step);
      }
    }
  }
  step(step: WakeupTranscriptStep): void {
    const { entities } = this.host;
    if (step.kind === "user_input") {
      this.read(step);
    } else if (step.kind === "planner") {
      this.planner(step);
    } else if (step.kind === "wakeup_message") {
      const report = wakeupReportOf(step);
      if (report.kind === "exit" || report.kind === "report") {
        let status: "succeeded" | "failed" = "failed";
        if (report.outcome === "completed") {
          status = "succeeded";
        }
        entities.end(report.name, status, "transcript");
      }
    } else if (step.kind === "tool_result" && isName(step.backgroundTaskId)) {
      entities.start(step.backgroundTaskId, "background", undefined, "transcript");
    }
  }
  read(step: Extract<WakeupTranscriptStep, { kind: "user_input" }>): void {
    const { events } = this.host;
    const match = withRead(this.reads, step);
    this.reads = match.reads;
    if (match.read !== undefined) {
      if (this.host.events.unread.has(match.read) && events.active?.opener !== match.read) {
        this.plannerState.hasReply = false;
      }
      events.confirm(match.read, "read");
    }
  }
  planner(step: Extract<WakeupTranscriptStep, { kind: "planner" }>): void {
    const { events } = this.host;
    this.plannerState.hasReply = false;
    this.plannerState.hasCancelled = step.isCancelled === true;
    if (step.isDiscarded === true) {
      this.text = streamedPastAttempt(this.text, step.content);
      events.trace.restartReply(events, this.text);
    } else if (!this.plannerState.hasCancelled && step.toolCalls.length === 0) {
      this.plannerState.hasReply = isName(step.content);
      events.trace.replyStep(events, step.content);
    }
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
    this.host.usage(update.seatd_context_tokens, "snapshot", "seatd_context_tokens");
    if (kind === "tool_call" || kind === "tool_call_update") {
      this.tool(update);
    }
    if (kind === "agent_message_chunk") {
      const text = stringField(recordField(update, "content"), "text");
      if (text !== undefined) {
        if (events.active === undefined) {
          events.trace.openTurn(events, null);
        }
        this.text += text;
        events.trace.turnOutput(events, { kind: "text", text });
      }
    }
  }
  tool(update: JsonRecord): void {
    const { entities, events } = this.host;
    const id = update.toolCallId;
    if (!isName(id)) {
      return;
    }
    if (update.sessionUpdate === "tool_call") {
      this.text = "";
      this.plannerState.hasReply = false;
      events.trace.turnOutput(events, { kind: "call" });
      const { trackedTask } = toolCardOf(update, [], "acp");
      const kind = kindOfCall({ name: stringField(update, "name") }, trackedTask);
      if (kind === "subagent") {
        entities.start(id, "subagent");
      }
      if (kind === "command") {
        entities.start(id, "background");
      }
    }
    const task = backgroundTaskFromText(toolResultTextOf(update));
    if (task !== undefined) {
      entities.start(task.taskId, "background");
    }
    if (update.status === "completed") {
      entities.end(id, "succeeded");
    }
    if (update.status === "failed") {
      entities.end(id, "failed");
    }
    if (update.status === "cancelled") {
      entities.end(id, "stopped");
    }
  }
}

export { AcpObservations };
