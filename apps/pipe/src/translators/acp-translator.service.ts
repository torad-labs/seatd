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
  elicitationRpcFrame,
  jsonRpcError,
  jsonRpcResult,
  requestPermissionRpcFrame,
  SERVER_ERROR_CODE,
  taskFrame,
  taskUpdateFrame,
} from "./acp-translator.policy.ts";
import {
  answerTurn,
  answerUnrun,
  type OpenTurn,
  type PendingPrompt,
} from "./acp-translator-answers.service.ts";
import { heldInterruptOf } from "./acp-translator-cancel.service.ts";
import {
  type AcpClientHost,
  handleAcpClientRecord,
  type OpenAcpPrompt,
  type PendingAcpConfig,
  sessionFrames,
} from "./acp-translator-client.service.ts";
import { AcpModes } from "./acp-translator-modes.service.ts";
import type { PipeTranslator, ReplacementNotice, TranslatorSessionContext } from "./pipe-translator.port.ts";
import {
  buildTranslatorAction,
  emptyTranslatorOutput,
  parseWireLine,
  refusalOf,
} from "./translator-wire.policy.ts";

const ACP_REQUIREMENTS: TranslatorRequirements = {
  translator: "acp",
  requiredInterfaces: ["conversation@1"],
  optionalInterfaces: ["prompt@1", "task@1", "usage@1", "drain@1"],
  requiredActions: ["input"],
  optionalActions: ["interrupt", "permission", "question", "set_model", "set_effort", "set_mode"],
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
  activeTurn: OpenTurn | undefined;
  readonly pendingPrompts = new Map<string, PendingPrompt>();
  readonly openRequests = new Map<string, OpenAcpPrompt>();
  readonly openRequestsByNative = new Map<string, string>();
  readonly pendingConfigs = new Map<string, PendingAcpConfig>();
  readonly modes = new AcpModes();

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
    this.modes.open(context.catalog);
    return emptyTranslatorOutput();
  }

  onClient(line: string): TranslatorOutput {
    const record = parseWireLine(line);
    if (record === undefined) {
      return emptyTranslatorOutput();
    }
    return handleAcpClientRecord(this, record);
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
    const prompt = this.pendingPrompts.get(receipt.id);
    if (prompt !== undefined) {
      if (receipt.outcome === "refused") {
        this.pendingPrompts.delete(receipt.id);
        return [
          jsonRpcError(prompt.rpcId, SERVER_ERROR_CODE, {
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
          message: refusalOf(receipt),
        }),
      ];
    }
    if (pending.configId === "mode") {
      this.modes.current = pending.value;
      return [jsonRpcResult(pending.rpcId, {})];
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
    if (event.kind !== "fact") {
      return emptyTranslatorOutput();
    }
    const { fact } = event;
    if (!isCoreFact(fact)) {
      const answered = this.modes.told(fact);
      return { frames: answered.flatMap((id) => sessionFrames(this, id)), actions: [] };
    }
    switch (fact.name) {
      case "input":
        if (fact.payload.status === "absorbed") {
          return { frames: [], actions: heldInterruptOf(this, fact.payload.input) };
        }
        return { frames: answerUnrun(this, fact.payload), actions: [] };
      case "turnOpened": {
        const { turn, opener } = fact.payload;
        this.activeTurn = { turn, opener, isInterrupted: false };
        return { frames: [], actions: heldInterruptOf(this, opener) };
      }
      case "turnEnded":
        return { frames: answerTurn(this, fact.payload), actions: [] };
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
    const frames = Array.from(this.pendingPrompts.values(), ({ rpcId }) =>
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
    const message = "session closed";
    const held = this.modes.held.splice(0).map((id) => jsonRpcError(id, SERVER_ERROR_CODE, { message }));
    return { frames: [...held, ...this.failPending(message)], actions: [] };
  }
}

function acpTranslator(options?: AcpTranslatorOptions): PipeTranslator {
  return new AcpTranslatorState(options);
}

export type { AcpTranslatorOptions };
export { ACP_REQUIREMENTS, acpTranslator };
