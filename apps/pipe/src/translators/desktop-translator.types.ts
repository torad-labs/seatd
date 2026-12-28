import type { TargetEntity } from "@seatd/protocol/pipe-actions.types";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import type { TranslatorAction } from "@seatd/protocol/pipe-translators.types";
import type { JsonRecord, TurnUsage } from "../acp/acp.types.ts";
import type { CardOwner } from "../acp/acp-card-decision.policy.ts";
import type { SessionRequest } from "../acp/acp-record-actions.policy.ts";
import type { DesktopClearRequest } from "./desktop-translator.policy.ts";
import type { DesktopMessages } from "./desktop-translator-messages.service.ts";
import type { DesktopTaskRecord } from "./desktop-translator-tasks.policy.ts";
import type { TranslatorSessionContext } from "./pipe-translator.port.ts";

interface DesktopTranslatorOptions {
  /** A selected translator's client reads the reply from result; native Desktop has its own transcript. */
  readonly shouldIncludeReply?: boolean;
  readonly model?: string;
  readonly effort?: string;
  readonly permissionMode?: string;
  readonly contextWindow?: number;
  timestamp?(): string;
  uuid?(): string;
}

interface OpenPromptCard {
  readonly prompt: string;
  readonly native: string;
  readonly call: string;
  readonly toolUseId: string;
  readonly kind: "permission" | "question";
  /** Exactly the input the card showed: the only one its approval covers. */
  readonly input: Fields;
  readonly callFingerprint?: string | undefined;
  readonly owner: CardOwner;
}

/** What a turn used, as far as the program has told it. */
interface TurnUse {
  model: string | undefined;
  counts: TurnUsage | undefined;
  /** How much context its model has. */
  window: number | undefined;
  /** All the tokens it was billed. */
  tokens: number | undefined;
  durationMs: number | undefined;
}

/** The turn the program has open. */
interface OpenTurn {
  readonly turn: string;
  /** The fact that opened it. */
  readonly fact: string;
  readonly use: TurnUse;
  /** What the model said since its last call, as Desktop was shown it while it was said. */
  spoken: string;
  /** How much of that it had said when it last took a message in: a reply to that message comes after it. */
  spokenBefore: number;
  /** How much of spoken has a transcript UUID, including words streamed ahead of a steer receipt. */
  committedThrough: number;
  readonly opener: string | null;
  /** A Stop reached it. */
  isInterrupted: boolean;
  /** Its end cut a tool call off. */
  isToolCut: boolean;
  /** Why the program refused the message that opened it. */
  refusal: string | undefined;
}

/** The message the model is writing, as far as Desktop was shown it. */
interface LiveMessage {
  readonly id: string;
  /** The blocks that are whole. */
  readonly blocks: JsonRecord[];
  /** Synthetic results for lost calls can precede the last block's identity on the record wire. */
  readonly lostResults: string[];
  /** The one being written after them. */
  open:
    | { readonly kind: "text" | "thinking"; text: string }
    | { readonly kind: "tool_use"; readonly block: JsonRecord }
    | undefined;
}

/** A setting Desktop changes, by the action that changes it. */
type DesktopSetting = "set_model" | "set_effort" | "set_mode";

interface PendingControl {
  readonly requestId: string;
  readonly subtype: DesktopSetting | "clear" | "stop_task" | SessionRequest;
  readonly requestedValue?: string;
  readonly isUnsupported?: boolean;
}

/** A call the program made of Desktop itself: its own id for it, and the action that answers it. */
interface SdkCall {
  readonly id: string;
  readonly reply: "reply_mcp" | "reply_hook";
}

type SessionStateTold = "idle" | "running" | "requires_action";

/** The drawn tool call Desktop is told a task's row is under, and the program's own name for that row's task. */
interface ToldTaskCall {
  readonly told: string;
  readonly own: string;
}

/** What the translator knows of one Desktop session, for the parts that speak for it. */
interface DesktopHost {
  readonly options: DesktopTranslatorOptions;
  readonly context: TranslatorSessionContext | undefined;
  readonly sessionId: string;
  readonly messages: DesktopMessages;
  readonly openCards: Map<string, OpenPromptCard>;
  /** The calls the program made of Desktop's own tools and hooks, not answered yet, by request id. */
  readonly sdkCalls: Map<string, SdkCall>;
  /** The tool calls Desktop was shown that have no result yet. */
  readonly openCalls: Set<string>;
  readonly tasks: Map<string, DesktopTaskRecord>;
  /** For each open task row that was left of a drawn tool call, that call (`desktop-translator-task-facts`). */
  readonly taskCalls: Map<string, ToldTaskCall>;
  readonly pendingControls: Map<string, PendingControl>;
  pendingClear: DesktopClearRequest | undefined;
  /** Clears asked while that one is under way, which it answers too. */
  readonly joinedClears: DesktopClearRequest[];
  activeTurn: OpenTurn | undefined;
  /** A hook's own answer, never a turn or delivery to the program. */
  hookReply?:
    | { input: string; text: string; model: string; window: number; error: string | undefined }
    | undefined;
  /** The state Desktop was last told the session is in. */
  toldState: SessionStateTold;
  hasEmittedInit: boolean;
  model: string;
  /** The effort in force, once it is known. */
  effort: string | undefined;
  permissionMode: string;
  spendUsd: number;
  contextTokens: number | undefined;
  /** How much context the model has, once it is known. */
  contextWindow: number | undefined;
  /** The last of each running total the program told, by what it counts. */
  readonly totals: Map<string, number>;
  /** What the last turn that ended used. */
  lastUse: TurnUse | undefined;
  /** When what is being told happened, by the stream's clock. */
  now: number;
  live: LiveMessage | undefined;
  /** When Desktop was last told that the model thinks. */
  thinkingBeatAt: number | undefined;
  nextUuid(): string;
  nextActionId(prefix: string): string;
  hasAction(actionName: string): boolean;
  makeAction(
    id: string,
    name: string,
    options: { readonly payload: Fields; readonly target?: TargetEntity },
  ): TranslatorAction;
}

export type {
  DesktopHost,
  DesktopSetting,
  DesktopTranslatorOptions,
  LiveMessage,
  OpenPromptCard,
  OpenTurn,
  PendingControl,
  SdkCall,
  SessionStateTold,
  ToldTaskCall,
  TurnUse,
};
