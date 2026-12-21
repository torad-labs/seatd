import type { TargetEntity } from "@seatd/protocol/pipe-actions.types";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isCoreFact, isName } from "@seatd/protocol/pipe-interfaces-core";
import type {
  TranslatorAction,
  TranslatorOutput,
  TranslatorRequirements,
  TranslatorStreamEvent,
} from "@seatd/protocol/pipe-translators.types";
import {
  cancelCardFrame,
  type DesktopClearRequest,
  desktopTextOf,
  parseDesktopClear,
} from "./desktop-translator.policy.ts";
import type { DesktopControlHost, OpenPromptCard, PendingControl } from "./desktop-translator.types.ts";
import {
  handleDesktopControlOutcome,
  handleDesktopControlRequest,
  handleDesktopControlResponse,
} from "./desktop-translator-controls.service.ts";
import { type DesktopFactHost, handleDesktopCoreFact } from "./desktop-translator-facts.service.ts";
import { clearHandshakeFrames, type DesktopTaskRecord } from "./desktop-translator-tasks.policy.ts";
import type { PipeTranslator, ReplacementNotice, TranslatorSessionContext } from "./pipe-translator.port.ts";
import { buildTranslatorAction, emptyTranslatorOutput, parseWireLine } from "./translator-wire.policy.ts";

const DESKTOP_REQUIREMENTS: TranslatorRequirements = {
  translator: "desktop",
  requiredInterfaces: ["conversation@1"],
  optionalInterfaces: ["prompt@1", "task@1", "usage@1", "drain@1"],
  requiredActions: ["input"],
  optionalActions: ["interrupt", "permission", "question", "set_model", "set_effort", "clear", "stop_task"],
};

interface DesktopTranslatorOptions {
  readonly model?: string;
  readonly effort?: string;
  readonly permissionMode?: string;
  readonly contextWindow?: number;
  timestamp?(): string;
}

class DesktopTranslatorState implements PipeTranslator, DesktopControlHost, DesktopFactHost {
  readonly name = "desktop";
  readonly requirements = DESKTOP_REQUIREMENTS;
  readonly options: DesktopTranslatorOptions;
  context: TranslatorSessionContext | undefined;
  sessionId = "";
  generation = 0;
  model: string;
  effort: string;
  permissionMode: string;
  hasEmittedInit = false;
  frameSequence = 0;
  actionSequence = 0;
  activeTurn: { readonly turn: string; readonly opener: string | null } | undefined;
  pendingClear: DesktopClearRequest | undefined;
  readonly pendingInputs = new Map<
    string,
    { readonly uuid: string; readonly line: string; isEchoed: boolean }
  >();
  readonly openCards = new Map<string, OpenPromptCard>();
  readonly tasks = new Map<string, DesktopTaskRecord>();
  readonly pendingControls = new Map<string, PendingControl>();
  tokens = 0;
  spendUsd = 0;
  contextTokens: number | undefined;

  constructor(options: DesktopTranslatorOptions = {}) {
    this.options = options;
    this.model = options.model ?? "default";
    this.effort = options.effort ?? "medium";
    this.permissionMode = options.permissionMode ?? "default";
  }

  get contextWindow(): number | undefined {
    return this.options.contextWindow;
  }

  nextUuid(): string {
    this.frameSequence += 1;
    return `${this.sessionId}:frame:${this.frameSequence}`;
  }

  nextActionId(prefix: string): string {
    this.actionSequence += 1;
    return `${prefix}:${this.generation}:${this.actionSequence}`;
  }

  hasAction(actionName: string): boolean {
    return this.context?.negotiation.available.actions.includes(actionName) ?? false;
  }

  makeAction(
    id: string,
    name: string,
    options: { readonly payload: Fields; readonly target?: TargetEntity },
  ): TranslatorAction {
    if (this.context === undefined) {
      throw new Error("desktop translator not opened");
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

  handleUserLine(line: string, record: Fields): TranslatorOutput {
    const clear = parseDesktopClear(line, {
      record,
      sessionId: this.sessionId,
      generation: this.generation,
    });
    if (clear !== undefined && this.hasAction("clear")) {
      this.pendingClear = clear;
      const actionId = this.nextActionId("clear");
      this.pendingControls.set(actionId, { requestId: clear.uuid, subtype: "clear" });
      return {
        frames: [],
        actions: [this.makeAction(actionId, "clear", { payload: { trigger: "clear" } })],
      };
    }
    let uuid = this.nextActionId("user");
    if (isName(record.uuid)) {
      ({ uuid } = record);
    }
    let content: unknown;
    if (isObject(record.message)) {
      ({ content } = record.message);
    }
    this.pendingInputs.set(uuid, { uuid, line, isEchoed: false });
    return {
      frames: [],
      actions: [this.makeAction(uuid, "input", { payload: { text: desktopTextOf(content) } })],
    };
  }

  onClient(line: string): TranslatorOutput {
    const record = parseWireLine(line);
    if (record === undefined) {
      return emptyTranslatorOutput();
    }
    if (record.type === "user") {
      return this.handleUserLine(line, record);
    }
    if (record.type === "control_request") {
      return handleDesktopControlRequest(this, record);
    }
    if (record.type === "control_response") {
      return handleDesktopControlResponse(this, record);
    }
    return emptyTranslatorOutput();
  }

  onStream(event: TranslatorStreamEvent): TranslatorOutput {
    if (event.kind === "outcome") {
      if (event.receipt.sender !== this.context?.actor) {
        return emptyTranslatorOutput();
      }
      return { frames: handleDesktopControlOutcome(this, event.receipt), actions: [] };
    }
    if (event.kind !== "fact" || !isCoreFact(event.fact)) {
      return emptyTranslatorOutput();
    }
    return { frames: handleDesktopCoreFact(this, event.fact), actions: [] };
  }

  onReplacement(notice: ReplacementNotice): TranslatorOutput {
    const frames = Array.from(this.openCards.keys(), cancelCardFrame);
    this.openCards.clear();
    this.activeTurn = undefined;
    this.generation = notice.generation;
    if (this.context !== undefined) {
      this.context = {
        ...this.context,
        generation: notice.generation,
        catalog: notice.catalog,
        negotiation: notice.negotiation,
      };
    }
    if (this.pendingClear !== undefined) {
      const clear = this.pendingClear;
      this.pendingClear = undefined;
      const isPending = Array.from(this.pendingControls.values()).some(
        (control) => control.subtype === "clear",
      );
      if (!isPending && notice.generation === clear.fromGeneration + 1) {
        this.pendingInputs.clear();
        this.tasks.clear();
        this.sessionId = `${clear.oldSessionId}:g${notice.generation}`;
        frames.push(
          ...clearHandshakeFrames(clear, {
            newSessionId: this.sessionId,
            model: this.model,
            permissionMode: this.permissionMode,
            capabilities: notice.negotiation.available.actions,
            timestamp: this.options.timestamp?.() ?? "1970-01-01T00:00:00.000Z",
            nextUuid: (): string => this.nextUuid(),
          }),
        );
      }
    }
    this.pendingControls.clear();
    return { frames, actions: [] };
  }

  close(): TranslatorOutput {
    const frames = Array.from(this.openCards.keys(), cancelCardFrame);
    this.openCards.clear();
    this.activeTurn = undefined;
    return { frames, actions: [] };
  }
}

function desktopTranslator(options?: DesktopTranslatorOptions): PipeTranslator {
  return new DesktopTranslatorState(options);
}

export type { DesktopTranslatorOptions };
export { DESKTOP_REQUIREMENTS, desktopTranslator };
