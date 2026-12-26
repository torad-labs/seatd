/* What the ledger of a pipe seat's open work with Desktop reads off one line (`pipe-open-turn.policy.ts`). */

type SeatFrame = Readonly<Record<string, unknown>>;

/** One line as the ledger reads it. */
interface DesktopRequest {
  readonly kind: "request";
  readonly requestId: string;
  readonly subtype: string;
  readonly withdraws?: string | undefined;
  /** The line that asked, for a request the program was given. */
  readonly line?: string;
  /** Another request was still owed an answer under this id: no answer can be told to be this one's own. */
  readonly isIdShared?: boolean;
  /** The program took a later request that sets the same thing, so this one's value is an older word. */
  readonly isOvertaken?: boolean;
  onAccepted?(folder?: string): void;
  /** The program answered the request with an error. */
  onRefused?(): void;
  /** The program stopped before it answered, and the one after it is asked the same. */
  onAskedAgain?(): void;
}

/** What is done once the program answers a request of Desktop's: on success, and on an error. */
interface RequestAnswer {
  /** `folder` is the one the program says the session works in now, in its answer to a move (`set_cwd`). */
  accept(folder?: string): void;
  refuse?(): void;
  /** The program stopped before it answered, and its answer is now the next program's to give. */
  askedAgain?(): void;
}

type SeatLine =
  | { readonly kind: "turn"; readonly isUser?: true }
  | { readonly kind: "result" }
  | DesktopRequest
  | {
      readonly kind: "response";
      /** Whether the program took what was asked. */
      readonly isSuccess?: boolean;
      readonly requestId: string;
      readonly isCancelled?: true;
      readonly withdrawn?: string | undefined;
      /** The folder the program says the session works in now, once it moved it. */
      readonly folder?: string | undefined;
    }
  | { readonly kind: "cancel"; readonly requestId: string }
  | { readonly kind: "sessionState"; readonly state: "running" | "idle" }
  | { readonly kind: "message"; readonly uuid: string; readonly state: "waiting" | "begun" | "over" }
  | { readonly kind: "other" };

/** Each UUID-less admission gets its own place even when two messages have identical content. */
interface AnonymousInput {
  readonly signature: bigint | undefined;
}

type InputKey = string | AnonymousInput;

export type { AnonymousInput, DesktopRequest, InputKey, RequestAnswer, SeatFrame, SeatLine };
