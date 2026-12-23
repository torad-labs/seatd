import type { JsonRecord } from "./acp.types.ts";
import type { WaitingAsk } from "./acp-session-state.types.ts";

/** Post-turn ACP work or controls observed while the user turn finalized asynchronously. */
type PostTurnEvent =
  | { readonly kind: "update"; readonly update: JsonRecord }
  | { readonly kind: "held_answered" }
  | { readonly kind: "asked"; readonly ask: WaitingAsk | undefined }
  | { readonly kind: "interrupt"; readonly isCancelling: boolean }
  | { readonly kind: "message_waiting"; readonly isWaiting: boolean };

export type { PostTurnEvent };
