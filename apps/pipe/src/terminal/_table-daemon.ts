import type { TerminalTurnReading } from "@seatd/protocol/terminal-turn";
import type { Answer, TerminalDaemon, TerminalInput } from "./terminal-bridge.types.ts";

const WAITING: TerminalTurnReading = {
  state: "waiting",
  at: null,
  isOpener: false,
  reply: null,
  isInterrupted: false,
  others: [],
  reason: null,
  isUnsent: false,
};

/** A daemon that answers from a table, by message, and drops the answers it is told to. */
class TableDaemon implements TerminalDaemon {
  readonly turns = new Map<string, TerminalTurnReading>();
  readonly refused = new Set<string>();
  readonly sent: string[] = [];
  lost = 0;
  /** For how many more looks the program is still there. */
  leavesAfter = 0;
  /** What happens as it leaves. */
  onGone: (() => void) | undefined;

  #answer<Value>(answer: Answer<Value>): Promise<Answer<Value>> {
    if (this.lost > 0) {
      this.lost -= 1;
      return Promise.resolve({ kind: "unanswered", reason: "the daemon is gone" });
    }
    return Promise.resolve(answer);
  }

  send(input: TerminalInput): Promise<Answer<string>> {
    if (this.refused.has(input.id)) {
      return this.#answer({ kind: "refused", reason: "no such seat" });
    }
    this.sent.push(input.id);
    return this.#answer({ kind: "answered", value: `m-${input.id}` });
  }

  isAlive(): Promise<Answer<boolean>> {
    this.leavesAfter -= Number(this.leavesAfter > 0);
    if (this.leavesAfter === 0) {
      this.onGone?.();
      this.onGone = undefined;
    }
    return this.#answer({ kind: "answered", value: this.leavesAfter > 0 });
  }

  turn(messageId: string): Promise<Answer<TerminalTurnReading>> {
    return this.#answer({ kind: "answered", value: this.turns.get(messageId) ?? WAITING });
  }
}

export { TableDaemon, WAITING };
