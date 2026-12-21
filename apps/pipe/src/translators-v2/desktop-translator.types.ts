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
  readonly input?: Fields;
  readonly callFingerprint?: string;
}

interface PendingControl {
  readonly requestId: string;
  readonly subtype: "set_model" | "set_effort" | "clear" | "stop_task";
  readonly requestedValue?: string;
}

interface DesktopControlHost {
  readonly context: TranslatorSessionContext | undefined;
  readonly sessionId: string;
  readonly contextWindow: number | undefined;
  readonly openCards: Map<string, OpenPromptCard>;
  readonly tasks: Map<string, DesktopTaskRecord>;
  readonly pendingControls: Map<string, PendingControl>;
  readonly activeTurn: { readonly turn: string; readonly opener: string | null } | undefined;
  readonly tokens: number;
  readonly spendUsd: number;
  readonly contextTokens: number | undefined;
  model: string;
  effort: string;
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

export type { DesktopControlHost, OpenPromptCard, PendingControl };
