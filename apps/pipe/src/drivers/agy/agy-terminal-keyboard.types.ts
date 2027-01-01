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
  /** Under review, typed, or AGY's queue on its way out of AGY's editor and back to it ("recall", "return"). */
  stage: "review" | "enter" | "recall" | "return";
  /** The queued message being taken back. */
  readonly target?: string;
  isAlternate: boolean;
  release(): void;
  done: Promise<void>;
  // The physical writer's wait for submit spacing.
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
