import type { Command, Observe } from "../../stream/operation.types.ts";
import type { View } from "./agy-editor.policy.ts";
import type { TerminalProfile } from "./agy-terminal-profile.policy.ts";

type Input = Extract<Command, { kind: "defer" | "steer" | "submit" }>;
// Ephemeral wire addresses. No prompt body survives the write.
interface InputAddress {
  readonly fingerprint: string;
  readonly isDirected: boolean;
  readonly length: number;
  readonly kind: Input["kind"];
  /** The command the message begins with. AGY answers most of its own on its screen and nowhere else. */
  readonly command?: string;
}
interface Write {
  id: string;
  fingerprint: string;
  length: number;
  /**
   * Under review, typed, AGY's queue on its way out of AGY's editor and back to it ("recall", "return"), or AGY's mode
   * key on its way to a mode.
   */
  stage: "review" | "enter" | "recall" | "return" | "mode";
  /** The queued message being taken back, or the mode asked for. */
  readonly target?: string;
  /** The mode AGY showed before the first press, and before the last one. */
  readonly start?: string;
  pressedAt?: string;
  isAlternate: boolean;
  release(): void;
  done: Promise<void>;
  // The physical writer's wait for submit spacing, or for AGY to show what a press did.
  wake?: ReturnType<typeof setTimeout> | undefined;
}
interface TerminalKeyboard {
  readonly ui: TerminalProfile;
  readonly inputIds: Map<string, InputAddress>;
  write: Write | undefined;
  keyboardChanged(): void;
  lastEnter: number;
  readonly observe: Observe;
  put(keys: string): void;
  clock(): number;
  frame(): string;
  view(): View | undefined;
  release(w: Write): void;
  waitForChange(): Promise<void>;
}

export type { Input, InputAddress, TerminalKeyboard, Write };
