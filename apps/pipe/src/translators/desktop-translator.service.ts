import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isCoreFact } from "@seatd/protocol/pipe-interfaces-core";
import type { TranslatorOutput, TranslatorStreamEvent } from "@seatd/protocol/pipe-translators.types";
import type { TaskRowCalls } from "./desktop-task-row-call.policy.ts";
import { cancelCardFrame, DESKTOP_REQUIREMENTS, noticeFrame } from "./desktop-translator.policy.ts";
import type {
  DesktopHost,
  DesktopTranslatorOptions,
  LiveMessage,
  OpenPromptCard,
  OpenTurn,
  PendingControl,
  SdkCall,
  SessionStateTold,
  TurnUse,
} from "./desktop-translator.types.ts";
import { handleDesktopControlResponse, handlePromptFact } from "./desktop-translator-cards.service.ts";
import { handleDesktopControlRequest, sessionReplyOf } from "./desktop-translator-controls.service.ts";
import { handleDesktopCoreFact } from "./desktop-translator-facts.service.ts";
import { DesktopMessages, inputOf } from "./desktop-translator-messages.service.ts";
import { noticesOf } from "./desktop-translator-notices.service.ts";
import { handleDesktopControlOutcome, refusePendingControls } from "./desktop-translator-outcomes.service.ts";
import { noteSettings, UNSET } from "./desktop-translator-settings.service.ts";
import type { DesktopTaskRecord } from "./desktop-translator-tasks.policy.ts";
import { endAbandoned, heldInterruptOf } from "./desktop-translator-turns.service.ts";
import type {
  ClientRefusal,
  PipeTranslator,
  ReplacementNotice,
  TranslatorSessionContext,
} from "./pipe-translator.port.ts";
import { TranslatorState } from "./translator-state.service.ts";
import { emptyTranslatorOutput, parseWireLine } from "./translator-wire.policy.ts";

class DesktopTranslatorState extends TranslatorState implements PipeTranslator, DesktopHost {
  readonly name = "desktop";
  readonly requirements = DESKTOP_REQUIREMENTS;
  readonly options: DesktopTranslatorOptions;
  sessionId = "";
  model: string;
  effort: string | undefined;
  permissionMode: string;
  hasEmittedInit = false;
  frameSequence = 0;
  activeTurn: OpenTurn | undefined;
  hookReply: DesktopHost["hookReply"];
  readonly messages = new DesktopMessages();
  readonly openCalls = new Map<string, string>();
  toldState: SessionStateTold = "idle";
  readonly openCards = new Map<string, OpenPromptCard>();
  readonly sdkCalls = new Map<string, SdkCall>();
  readonly tasks = new Map<string, DesktopTaskRecord>();
  readonly taskCalls: TaskRowCalls = new Map();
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
    super();
    this.options = options;
    this.model = options.model ?? UNSET;
    this.effort = options.effort;
    this.permissionMode = options.permissionMode ?? UNSET;
  }

  nextUuid(): string {
    this.frameSequence += 1;
    return this.options.uuid?.() ?? `${this.sessionId}:frame:${this.frameSequence}`;
  }

  open(context: TranslatorSessionContext): TranslatorOutput {
    this.context = context;
    this.sessionId = context.sessionId;
    this.generation = context.generation;
    return emptyTranslatorOutput();
  }

  handleUserLine(line: string, record: Fields): TranslatorOutput {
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
      this.context = { ...this.context, ...notice };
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

export { desktopTranslator };
