import type { Command, Observe } from "../../stream/operation.types.ts";
import type { View } from "./agy-editor.policy.ts";
import type { TerminalProfile } from "./agy-terminal-profile.policy.ts";

type Input = Extract<Command, { kind: "defer" | "steer" | "submit" }>;
interface Action {
  id: string;
  target: string;
  kind: "promote" | "recall" | "clear";
  count: number;
  isIssued: boolean;
  hasDeparted?: boolean;
  isReceived?: boolean;
}
// Ephemeral wire addresses. No prompt body survives the write.
interface Receipt {
  readonly fingerprint: string;
  readonly isDirected: boolean;
  readonly length: number;
  readonly isAtIdle: boolean;
  witnessed?: true;
}
interface Write {
  id: string;
  fingerprint: string;
  length: number;
  stage: "review" | "draft" | "enter";
  isAlternate: boolean;
  type?: (() => void) | undefined;
  release(): void;
  done: Promise<void>;
  wake?: ReturnType<typeof setTimeout> | undefined;
}
interface TerminalKeyboard {
  readonly ui: TerminalProfile;
  readonly refs: Map<string, Receipt>;
  action: Action | undefined;
  write: Write | undefined;
  keyboardChanged(): void;
  visibleCount: number;
  lastEnter: number;
  readonly observe: Observe;
  put(keys: string): void;
  clock(): number;
  view(): View | undefined;
  same(v: View, ids?: string[]): boolean;
  release(w: Write): void;
  enter(w: Write, isAlternate?: boolean): void;
  redraw(): void;
  confirmPromotion(): void;
  resolve(status: "applied" | "uncertain" | "recalled" | "too_late"): void;
}

export type { Action, Input, Receipt, TerminalKeyboard, Write };
