import type { TargetEntity } from "@seatd/protocol/pipe-actions.types";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isCoreFact } from "@seatd/protocol/pipe-interfaces-core";
import type {
  TranslatorAction,
  TranslatorOutput,
  TranslatorRequirements,
  TranslatorStreamEvent,
} from "@seatd/protocol/pipe-translators.types";
import { SESSION_REQUESTS } from "../acp/acp-record-actions.policy.ts";
import {
  cancelCardFrame,
  type DesktopClearRequest,
  noticeFrame,
  parseDesktopClear,
} from "./desktop-translator.policy.ts";
import type {
  DesktopHost,
  DesktopTranslatorOptions,
  LiveMessage,
  OpenPromptCard,
  OpenTurn,
  PendingControl,
  SdkCall,
  SessionStateTold,
  ToldTaskCall,
  TurnUse,
} from "./desktop-translator.types.ts";
import { handleDesktopControlResponse, handlePromptFact } from "./desktop-translator-cards.service.ts";
import { handleDesktopControlRequest, sessionReplyOf } from "./desktop-translator-controls.service.ts";
import { handleDesktopCoreFact } from "./desktop-translator-facts.service.ts";
import { DesktopMessages, inputOf } from "./desktop-translator-messages.service.ts";
import { noticesOf } from "./desktop-translator-notices.service.ts";
import { handleDesktopControlOutcome, refusePendingControls } from "./desktop-translator-outcomes.service.ts";
import { noteSettings, UNSET } from "./desktop-translator-settings.service.ts";
import {
  clearedFrames,
  clearHandshakeFrames,
  type DesktopTaskRecord,
} from "./desktop-translator-tasks.policy.ts";
import { endAbandoned, heldInterruptOf } from "./desktop-translator-turns.service.ts";
import type {
  ClientRefusal,
  PipeTranslator,
  ReplacementNotice,
  TranslatorSessionContext,
} from "./pipe-translator.port.ts";
import { buildTranslatorAction, emptyTranslatorOutput, parseWireLine } from "./translator-wire.policy.ts";

const DESKTOP_REQUIREMENTS: TranslatorRequirements = {
  translator: "desktop",
  requiredInterfaces: ["conversation@1"],
  optionalInterfaces: ["prompt@1", "task@1", "tool@1", "usage@1", "drain@1"],
  requiredActions: ["input"],
  optionalActions: [
    "interrupt",
    "permission",
    "question",
    "set_model",
    "set_effort",
    "set_mode",
    "clear",
    "stop_task",
    "stop_carried_task",
    "interrupt_session",
    ...SESSION_REQUESTS,
    "reply_mcp",
    "reply_hook",
  ],
};

class DesktopTranslatorState implements PipeTranslator, DesktopHost {
  readonly name = "desktop";
  readonly requirements = DESKTOP_REQUIREMENTS;
  readonly options: DesktopTranslatorOptions;
  context: TranslatorSessionContext | undefined;
  sessionId = "";
  generation = 0;
  model: string;
  effort: string | undefined;
  permissionMode: string;
  hasEmittedInit = false;
  frameSequence = 0;
  actionSequence = 0;
  activeTurn: OpenTurn | undefined;
  hookReply: DesktopHost["hookReply"];
  pendingClear: DesktopClearRequest | undefined;
  readonly joinedClears: DesktopClearRequest[] = [];
  readonly messages = new DesktopMessages();
  readonly openCalls = new Set<string>();
  toldState: SessionStateTold = "idle";
  readonly openCards = new Map<string, OpenPromptCard>();
  readonly sdkCalls = new Map<string, SdkCall>();
  readonly tasks = new Map<string, DesktopTaskRecord>();
  readonly taskCalls = new Map<string, ToldTaskCall>();
  readonly pendingControls = new Map<string, PendingControl>();
  spendUsd = 0;
  contextTokens: number | undefined;
  contextWindow: number | undefined;
  readonly totals = new Map<string, number>();
  lastUse: TurnUse | undefined;
  now = 0;
  live: LiveMessage | undefined;
  thinkingBeatAt: number | undefined;

  constructor(options: DesktopTranslatorOptions = {}) {
    this.options = options;
    this.model = options.model ?? UNSET;
    this.effort = options.effort;
    this.permissionMode = options.permissionMode ?? UNSET;
    this.contextWindow = options.contextWindow;
  }

  nextUuid(): string {
    this.frameSequence += 1;
    return this.options.uuid?.() ?? `${this.sessionId}:frame:${this.frameSequence}`;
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
      if (this.pendingClear !== undefined) {
        const isKnown = [this.pendingClear, ...this.joinedClears].some((asked) => asked.uuid === clear.uuid);
        if (!isKnown) {
          this.joinedClears.push(clear);
        }
        return emptyTranslatorOutput();
      }
      this.pendingClear = clear;
      const actionId = this.nextActionId("clear");
      this.pendingControls.set(actionId, { requestId: clear.uuid, subtype: "clear" });
      return {
        frames: [],
        actions: [this.makeAction(actionId, "clear", { payload: { trigger: "clear" } })],
      };
    }
    const uuid = this.messages.admit(line, record, this.options.uuid?.() ?? this.nextActionId("user"));
    if (uuid === undefined) {
      return emptyTranslatorOutput();
    }
    const payload = inputOf(record, this.context?.catalog);
    return { frames: [], actions: [this.makeAction(uuid, "input", { payload })] };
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
    if (event.kind !== "fact") {
      return emptyTranslatorOutput();
    }
    const { fact } = event;
    if (!isCoreFact(fact)) {
      if (fact.name === "sessionReply") {
        return sessionReplyOf(this, fact.payload);
      }
      noteSettings(this, fact);
      return { frames: noticesOf(this, fact), actions: [] };
    }
    this.now = event.at;
    if (fact.name === "promptOpened" || fact.name === "promptSettled") {
      return handlePromptFact(this, fact);
    }
    // What a fact says of a turn or a message may be what a Stop was waiting for.
    return { frames: handleDesktopCoreFact(this, fact), actions: heldInterruptOf(this) };
  }

  /** What Desktop sent that went no further is answered under its own id, and said in the transcript otherwise. */
  onRefused({ id, name, reason }: ClientRefusal): TranslatorOutput {
    const receipt = { id: id ?? "", outcome: "refused", detail: reason } as const;
    const frames = handleDesktopControlOutcome(this, receipt, name);
    if (frames.length === 0) {
      frames.push(noticeFrame(this.sessionId, `Not sent: ${reason}`, { uuid: this.nextUuid() }));
    }
    return { frames, actions: [] };
  }

  onReplacement(notice: ReplacementNotice): TranslatorOutput {
    const frames = [...this.openCards.keys(), ...this.sdkCalls.keys()].map(cancelCardFrame);
    this.openCards.clear();
    this.hookReply = undefined;
    this.sdkCalls.clear();
    this.openCalls.clear();
    if (Object.hasOwn(notice.catalog.facts, "notice")) {
      this.hasEmittedInit = false;
    }
    frames.push(
      ...endAbandoned(this, {
        error: "the program was replaced before it finished this",
        hasSuccessor: true,
      }),
    );
    this.generation = notice.generation;
    if (this.context !== undefined) {
      this.context = {
        ...this.context,
        generation: notice.generation,
        catalog: notice.catalog,
        negotiation: notice.negotiation,
      };
    }
    const clear = this.pendingClear;
    if (clear !== undefined) {
      const isPending = Array.from(this.pendingControls.values()).some(
        (control) => control.subtype === "clear",
      );
      if (!isPending && notice.generation === clear.fromGeneration + 1) {
        this.pendingClear = undefined;
        this.tasks.clear();
        this.taskCalls.clear();
        this.sessionId = `${clear.oldSessionId}:g${notice.generation}`;
        const session = { newSessionId: this.sessionId, nextUuid: (): string => this.nextUuid() };
        frames.push(
          ...clearHandshakeFrames(clear, {
            ...session,
            model: this.model,
            permissionMode: this.permissionMode,
            capabilities: notice.negotiation.available.actions,
            timestamp: this.options.timestamp?.() ?? "1970-01-01T00:00:00.000Z",
          }),
          ...this.joinedClears.splice(0).flatMap((joined) => clearedFrames(joined, session)),
        );
      }
    }
    frames.push(...refusePendingControls(this, "the program was replaced before it answered"));
    return { frames, actions: [] };
  }

  close(): TranslatorOutput {
    const frames = [...this.openCards.keys(), ...this.sdkCalls.keys()].map(cancelCardFrame);
    this.openCards.clear();
    this.hookReply = undefined;
    this.sdkCalls.clear();
    const error = "the session closed before this was finished";
    frames.push(...endAbandoned(this, { error, hasSuccessor: false }), ...refusePendingControls(this, error));
    return { frames, actions: [] };
  }
}

function desktopTranslator(options?: DesktopTranslatorOptions): PipeTranslator {
  return new DesktopTranslatorState(options);
}

export { DESKTOP_REQUIREMENTS, desktopTranslator };
