import type { TargetEntity } from "@seatd/protocol/pipe-actions.types";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import type { TranslatorAction } from "@seatd/protocol/pipe-translators.types";
import type { DesktopClearRequest } from "./desktop-translator.policy.ts";
import type { DesktopTaskRecord } from "./desktop-translator-tasks.policy.ts";
import type { TranslatorSessionContext } from "./pipe-translator.port.ts";

interface OpenPromptCard {
  readonly prompt: string;
  readonly native: string;
  readonly call: string;
  readonly kind: "permission" | "question";
  readonly tool?: string;
  readonly title?: string;
  /** Exactly the input the card showed: the only one its approval covers. */
  readonly input: Fields;
  readonly callFingerprint?: string;
}

/** The turn the program has open. */
interface OpenTurn {
  readonly turn: string;
  readonly opener: string | null;
  /** A Stop that came before the turn has already interrupted it. */
  isInterrupted: boolean;
}

/** A message Desktop sent, until the turn it is part of ends. */
interface PendingInput {
  readonly uuid: string;
  readonly line: string;
  /** The uuid is one Desktop knows, so it may be told where the message stands. */
  readonly isDesktops: boolean;
  isEchoed: boolean;
  isInTurn: boolean;
  /** The program gave it back to be run later, by itself or by what replaces it. */
  isRequeued: boolean;
  /** A Stop reached it before any turn was open, so the turn it opens is interrupted at once. */
  isStopped: boolean;
}

interface PendingControl {
  readonly requestId: string;
  readonly subtype: "set_model" | "set_effort" | "clear" | "stop_task";
  readonly requestedValue?: string;
}

interface DesktopFactHost {
  readonly sessionId: string;
  readonly model: string;
  readonly pendingInputs: Map<string, PendingInput>;
  /** The tool calls Desktop was shown that have no result yet. */
  readonly openCalls: Set<string>;
  /** Whether a tool call of the open turn was cut off by its end. */
  isToolCut: boolean;
  readonly openCards: Map<string, OpenPromptCard>;
  readonly tasks: Map<string, DesktopTaskRecord>;
  readonly answeredInputs: Set<string>;
  activeTurn: OpenTurn | undefined;
  tokens: number;
  spendUsd: number;
  contextTokens: number | undefined;
  nextUuid(): string;
}

interface DesktopControlHost {
  readonly context: TranslatorSessionContext | undefined;
  readonly sessionId: string;
  readonly contextWindow: number | undefined;
  readonly openCards: Map<string, OpenPromptCard>;
  readonly tasks: Map<string, DesktopTaskRecord>;
  readonly pendingControls: Map<string, PendingControl>;
  readonly pendingInputs: Map<string, PendingInput>;
  /** Messages that were answered as never run, which no later turn may answer again. */
  readonly answeredInputs: Set<string>;
  activeTurn: OpenTurn | undefined;
  readonly tokens: number;
  readonly spendUsd: number;
  readonly contextTokens: number | undefined;
  model: string;
  /** The effort in force, once it is known. */
  effort: string | undefined;
  permissionMode: string;
  hasEmittedInit: boolean;
  pendingClear: DesktopClearRequest | undefined;
  nextUuid(): string;
  nextActionId(prefix: string): string;
  hasAction(actionName: string): boolean;
  makeAction(
    id: string,
    name: string,
    options: { readonly payload: Fields; readonly target?: TargetEntity },
  ): TranslatorAction;
}

export type { DesktopControlHost, DesktopFactHost, OpenPromptCard, OpenTurn, PendingControl, PendingInput };
