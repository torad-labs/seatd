import type { TargetEntity } from "@seatd/protocol/pipe-actions.types";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import type { TranslatorAction } from "@seatd/protocol/pipe-translators.types";
import type { DesktopClearRequest } from "./desktop-translator.policy.ts";
import type { DesktopMessages } from "./desktop-translator-messages.service.ts";
import type { DesktopTaskRecord } from "./desktop-translator-tasks.policy.ts";
import type { TranslatorSessionContext } from "./pipe-translator.port.ts";

interface OpenPromptCard {
  readonly prompt: string;
  readonly native: string;
  readonly call: string;
  readonly kind: "permission" | "question";
  /** Exactly the input the card showed: the only one its approval covers. */
  readonly input: Fields;
  readonly callFingerprint?: string | undefined;
}

/** The turn the program has open. */
interface OpenTurn {
  readonly turn: string;
  readonly opener: string | null;
  /** A Stop reached it. */
  isInterrupted: boolean;
  /** Its end cut a tool call off. */
  isToolCut: boolean;
  /** Why the program refused the message that opened it. */
  refusal: string | undefined;
}

interface PendingControl {
  readonly requestId: string;
  readonly subtype: "set_model" | "set_effort" | "clear" | "stop_task";
  readonly requestedValue?: string;
}

/** What the translator knows of one Desktop session, for the parts that speak for it. */
interface DesktopHost {
  readonly context: TranslatorSessionContext | undefined;
  readonly sessionId: string;
  readonly contextWindow: number | undefined;
  readonly messages: DesktopMessages;
  readonly openCards: Map<string, OpenPromptCard>;
  /** The tool calls Desktop was shown that have no result yet. */
  readonly openCalls: Set<string>;
  readonly tasks: Map<string, DesktopTaskRecord>;
  readonly pendingControls: Map<string, PendingControl>;
  pendingClear: DesktopClearRequest | undefined;
  activeTurn: OpenTurn | undefined;
  /** Desktop was told that the session waits for the person. */
  isAwaitingPerson: boolean;
  hasEmittedInit: boolean;
  model: string;
  /** The effort in force, once it is known. */
  effort: string | undefined;
  permissionMode: string;
  tokens: number;
  spendUsd: number;
  contextTokens: number | undefined;
  nextUuid(): string;
  nextActionId(prefix: string): string;
  hasAction(actionName: string): boolean;
  makeAction(
    id: string,
    name: string,
    options: { readonly payload: Fields; readonly target?: TargetEntity },
  ): TranslatorAction;
}

export type { DesktopHost, OpenPromptCard, OpenTurn, PendingControl };
