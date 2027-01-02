import type { Command, Observe } from "../../stream/operation.types.ts";
import type { View } from "./agy-editor.policy.ts";
import type { TerminalProfile } from "./agy-terminal-profile.policy.ts";

type Input = Extract<Command, { kind: "defer" | "steer" | "submit" }>;
// Ephemeral wire addresses. No prompt body survives the write.
interface InputAddress {
  readonly fingerprint: string;
  readonly length: number;
  readonly kind: Input["kind"];
  /** The command the message begins with. AGY answers most of its own on its screen and nowhere else. */
  readonly command?: string;
  /** The front end did not send it. */
  readonly isForeign?: boolean;
}
/** What a Stop left of the messages AGY held. */
interface HandedBack {
  /** Those AGY dropped before it began them, by name. Each one's turn ends with the Stop. */
  readonly dropped: readonly string[];
  /** The text the person has back to go on writing. */
  readonly draft: string;
}
interface Write {
  readonly id: string;
  readonly fingerprint: string;
  readonly length: number;
  /** A message under review, one typed, or a key of AGY's typed: the last two until AGY draws its editor after them. */
  stage: "review" | "enter" | "key";
  readonly isAlternate: boolean;
  release(): void;
  readonly done: Promise<void>;
  // The physical writer's wait for the spacing AGY needs between two Enters, or between two presses of one key.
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

export type { HandedBack, Input, InputAddress, TerminalKeyboard, Write };
