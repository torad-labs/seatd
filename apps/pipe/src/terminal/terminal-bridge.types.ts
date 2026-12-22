import type { TerminalTurnReading } from "@seatd/protocol/terminal-turn";

/** What the launcher gives the bridge: one input, under the id its action has. */
interface TerminalInput {
  readonly id: string;
  readonly text: string;
}

/** What the bridge says, one JSON line each. Every one is what the program's transcript shows, or that it never will. */
type TerminalEvent =
  | { readonly event: "entered" | "joined" | "absorbed" | "dropped" | "uncertain"; readonly input: string }
  | { readonly event: "person" }
  | { readonly event: "ended"; readonly reply: string | null; readonly isInterrupted?: true };

/** The daemon, as the bridge needs it. A call that got no answer says so, and may be made again. */
interface TerminalDaemon {
  /** Types `text` as a person would, once however often it is asked, and gives the message's id; or why it was refused. */
  send(input: TerminalInput): Promise<Answer<string>>;
  turn(messageId: string): Promise<Answer<TerminalTurnReading>>;
  /** Whether the program still runs in its terminal. */
  isAlive(): Promise<Answer<boolean>>;
}

type Answer<Value> =
  | { readonly kind: "answered"; readonly value: Value }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "unanswered"; readonly reason: string };

export type { Answer, TerminalDaemon, TerminalEvent, TerminalInput };
