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
  step?: number;
}
// Ephemeral wire addresses. No prompt body survives the write.
interface InputAddress {
  readonly fingerprint: string;
  readonly isDirected: boolean;
  readonly length: number;
  readonly kind: Input["kind"];
}
interface Write {
  id: string;
  fingerprint: string;
  length: number;
  stage: "review" | "draft" | "enter";
  isAlternate: boolean;
  release(): void;
  done: Promise<void>;
  // The physical writer can wait on submit spacing or a repaint, never both here.
  wake?: ReturnType<typeof setTimeout> | PromiseWithResolvers<void> | undefined;
}
interface TerminalKeyboard {
  readonly ui: TerminalProfile;
  readonly inputIds: Map<string, InputAddress>;
  action: Action | undefined;
  write: Write | undefined;
  keyboardChanged(): void;
  visibleCount: number;
  lastEnter: number;
  readonly observe: Observe;
  put(keys: string): void;
  clock(): number;
  view(): View | undefined;
  addressedView(): View | undefined;
  same(v: View, ids?: string[]): boolean;
  release(w: Write): void;
  enter(w: Write, isAlternate?: boolean): void;
  waitForChange(): Promise<void>;
  spacingElapsed(w: Write): void;
  redraw(): void;
  confirmPromotion(): void;
  resolve(status: "applied" | "uncertain" | "recalled" | "too_late"): void;
}

export type { Action, Input, InputAddress, TerminalKeyboard, Write };
