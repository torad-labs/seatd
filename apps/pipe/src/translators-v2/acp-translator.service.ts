import type { ActionReceipt, TargetEntity } from "@seatd/protocol/pipe-actions.types";
import type { CoreFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isCoreFact } from "@seatd/protocol/pipe-interfaces-core";
import type {
  TranslatorAction,
  TranslatorOutput,
  TranslatorRequirements,
  TranslatorStreamEvent,
} from "@seatd/protocol/pipe-translators.types";
import {
  acpConfigOptionsOf,
  agentMessageChunkFrame,
  elicitationRpcFrame,
  jsonRpcError,
  jsonRpcResult,
  type RpcId,
  requestPermissionRpcFrame,
  SERVER_ERROR_CODE,
  taskFrame,
  taskUpdateFrame,
} from "./acp-translator.policy.ts";
import {
  type AcpClientHost,
  handleAcpClientRecord,
  type OpenAcpPrompt,
  type PendingAcpConfig,
} from "./acp-translator-client.service.ts";
import type { PipeTranslator, ReplacementNotice, TranslatorSessionContext } from "./pipe-translator.port.ts";
import { buildTranslatorAction, emptyTranslatorOutput, parseWireLine } from "./translator-wire.policy.ts";

const ACP_REQUIREMENTS: TranslatorRequirements = {
  translator: "acp",
  requiredInterfaces: ["conversation@1"],
  optionalInterfaces: ["prompt@1", "task@1", "usage@1", "drain@1"],
  requiredActions: ["input"],
  optionalActions: ["interrupt", "permission", "question", "set_model", "set_effort"],
};

interface AcpTranslatorOptions {
  readonly model?: string;
  readonly effort?: string;
}

class AcpTranslatorState implements PipeTranslator, AcpClientHost {
  readonly name = "acp";
  readonly requirements = ACP_REQUIREMENTS;
  context: TranslatorSessionContext | undefined;
  sessionId = "";
  generation = 0;
  model: string;
  effort: string;
  actionSeq = 0;
  rpcSeq = 0;
  activeTurn: string | undefined;
  readonly pendingPrompts = new Map<string, RpcId>();
  readonly openRequests = new Map<string, OpenAcpPrompt>();
  readonly openRequestsByNative = new Map<string, string>();
  readonly pendingConfigs = new Map<string, PendingAcpConfig>();

  constructor(options: AcpTranslatorOptions = {}) {
    this.model = options.model ?? "default";
    this.effort = options.effort ?? "medium";
  }

  hasAction(actionName: string): boolean {
    return this.context?.negotiation.available.actions.includes(actionName) ?? false;
  }

  nextActionId(prefix: string): string {
    this.actionSeq += 1;
    return `${prefix}:${this.generation}:${this.actionSeq}`;
  }

  makeAction(
    id: string,
    name: string,
    options: { readonly payload: Fields; readonly target?: TargetEntity },
  ): TranslatorAction {
    if (this.context === undefined) {
      throw new Error("acp translator not opened");
    }
    return buildTranslatorAction({
      id,
      source: this.context.source,
      actor: this.context.actor,
      generation: this.generation,
      name,
      payload: options.payload,
      targetEntity: options.target,
    });
  }

  open(context: TranslatorSessionContext): TranslatorOutput {
    this.context = context;
    this.sessionId = context.sessionId;
    this.generation = context.generation;
    return emptyTranslatorOutput();
  }

  onClient(line: string): TranslatorOutput {
    const record = parseWireLine(line);
    if (record === undefined) {
      return emptyTranslatorOutput();
    }
    return handleAcpClientRecord(this, record);
  }

  onTurnEnded(fact: Extract<CoreFact, { readonly name: "turnEnded" }>): string[] {
    const frames: string[] = [];
    this.activeTurn = undefined;
    if (fact.payload.status === "succeeded" && fact.payload.reply !== null && fact.payload.reply.length > 0) {
      frames.push(agentMessageChunkFrame(this.sessionId, fact.payload.reply));
    }
    const { opener } = fact.payload;
    if (opener !== null) {
      const rpcId = this.pendingPrompts.get(opener);
      if (rpcId !== undefined) {
        this.pendingPrompts.delete(opener);
        if (fact.payload.status === "succeeded") {
          frames.push(jsonRpcResult(rpcId, { stopReason: "end_turn" }));
        } else if (fact.payload.status === "interrupted") {
          frames.push(jsonRpcResult(rpcId, { stopReason: "cancelled" }));
        } else {
          frames.push(jsonRpcError(rpcId, SERVER_ERROR_CODE, { message: fact.payload.status }));
        }
      }
    }
    return frames;
  }

  onPromptOpened(fact: Extract<CoreFact, { readonly name: "promptOpened" }>): string[] {
    this.rpcSeq += 1;
    const rpcId = `seatd-acp-${this.generation}-${this.rpcSeq}`;
    const { prompt, native, call, kind, tool, title, input, callFingerprint } = fact.payload;
    this.openRequests.set(rpcId, {
      rpcId,
      prompt,
      native,
      call,
      kind,
      ...(tool !== undefined && { tool }),
      ...(title !== undefined && { title }),
      ...(input !== undefined && { input }),
      ...(callFingerprint !== undefined && { callFingerprint }),
    });
    this.openRequestsByNative.set(native, rpcId);
    if (kind === "question") {
      return [
        elicitationRpcFrame({
          rpcId,
          sessionId: this.sessionId,
          promptId: prompt,
          callId: call,
          message: title,
          input,
        }),
      ];
    }
    return [
      requestPermissionRpcFrame({
        rpcId,
        sessionId: this.sessionId,
        callId: call,
        title: title ?? tool ?? native,
        kind: tool,
        rawInput: input,
      }),
    ];
  }

  onPromptSettled(fact: Extract<CoreFact, { readonly name: "promptSettled" }>): string[] {
    const rpcId = this.openRequestsByNative.get(fact.payload.native);
    if (rpcId === undefined) {
      return [];
    }
    this.openRequestsByNative.delete(fact.payload.native);
    this.openRequests.delete(rpcId);
    if (fact.payload.outcome === "withdrawn" || fact.payload.outcome === "lost") {
      return [
        taskUpdateFrame({
          sessionId: this.sessionId,
          taskId: fact.payload.call,
          kind: fact.payload.kind,
          status: "cancelled",
        }),
      ];
    }
    return [];
  }

  handleOutcome(receipt: ActionReceipt): string[] {
    const promptRpcId = this.pendingPrompts.get(receipt.id);
    if (promptRpcId !== undefined) {
      if (receipt.outcome === "refused") {
        this.pendingPrompts.delete(receipt.id);
        return [
          jsonRpcError(promptRpcId, SERVER_ERROR_CODE, {
            message: receipt.detail ?? receipt.reason ?? "input refused",
          }),
        ];
      }
      return [];
    }
    const pending = this.pendingConfigs.get(receipt.id);
    if (pending === undefined || (receipt.outcome !== "applied" && receipt.outcome !== "refused")) {
      return [];
    }
    this.pendingConfigs.delete(receipt.id);
    if (receipt.outcome === "refused") {
      return [
        jsonRpcError(pending.rpcId, SERVER_ERROR_CODE, {
          message: receipt.detail ?? receipt.reason ?? receipt.outcome,
        }),
      ];
    }
    if (pending.configId === "model") {
      this.model = pending.value;
    } else {
      this.effort = pending.value;
    }
    return [jsonRpcResult(pending.rpcId, { configOptions: acpConfigOptionsOf(this.model, this.effort) })];
  }

  onStream(event: TranslatorStreamEvent): TranslatorOutput {
    if (event.kind === "outcome") {
      if (event.receipt.sender !== this.context?.actor) {
        return emptyTranslatorOutput();
      }
      return { frames: this.handleOutcome(event.receipt), actions: [] };
    }
    if (event.kind !== "fact" || !isCoreFact(event.fact)) {
      return emptyTranslatorOutput();
    }
    const { fact } = event;
    switch (fact.name) {
      case "turnOpened":
        this.activeTurn = fact.payload.turn;
        return emptyTranslatorOutput();
      case "turnEnded":
        return { frames: this.onTurnEnded(fact), actions: [] };
      case "promptOpened":
        return { frames: this.onPromptOpened(fact), actions: [] };
      case "promptSettled":
        return { frames: this.onPromptSettled(fact), actions: [] };
      case "taskStarted":
      case "taskEnded":
        return { frames: [taskFrame(this.sessionId, fact)], actions: [] };
      default:
        return emptyTranslatorOutput();
    }
  }

  failPending(reason: string): string[] {
    const frames = Array.from(this.pendingPrompts.values(), (rpcId) =>
      jsonRpcError(rpcId, SERVER_ERROR_CODE, { message: reason }),
    );
    for (const pending of this.pendingConfigs.values()) {
      frames.push(jsonRpcError(pending.rpcId, SERVER_ERROR_CODE, { message: reason }));
    }
    this.pendingPrompts.clear();
    this.pendingConfigs.clear();
    this.openRequests.clear();
    this.openRequestsByNative.clear();
    this.activeTurn = undefined;
    return frames;
  }

  onReplacement(notice: ReplacementNotice): TranslatorOutput {
    this.generation = notice.generation;
    if (this.context !== undefined) {
      this.context = {
        ...this.context,
        generation: notice.generation,
        catalog: notice.catalog,
        negotiation: notice.negotiation,
      };
    }
    return { frames: this.failPending("generation replaced"), actions: [] };
  }

  close(): TranslatorOutput {
    return { frames: this.failPending("session closed"), actions: [] };
  }
}

function acpTranslator(options?: AcpTranslatorOptions): PipeTranslator {
  return new AcpTranslatorState(options);
}

export type { AcpTranslatorOptions };
export { ACP_REQUIREMENTS, acpTranslator };
