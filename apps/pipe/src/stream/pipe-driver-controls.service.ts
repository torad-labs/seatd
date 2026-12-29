import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { PipeAction } from "@seatd/protocol/pipe-actions.types";
import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";

/** What each request to end something names in its payload. */
const ENDS: ReadonlyMap<string, string> = new Map([
  ["interrupt", "turn"],
  ["stop_task", "task"],
]);

/** The program's own setup request, as an action, and the fact that says what the program answered. */
const SETUP = "initialize";
const SETUP_FACT = "setup";

/** What came of a request: it did what it asked, or it will not. */
interface Settled {
  readonly outcome: "applied" | "refused";
  readonly detail?: string;
}

/**
 * Requests to end a turn or a task, each settled by the end of what it names and never by the program's yes, and
 * requests to set the program up, each settled by the program's own answer to it.
 */
class DriverControls {
  readonly settle: (action: PipeAction, settled: Settled) => void;
  readonly waiting = new Map<string, PipeAction[]>();
  /** Whether the adapter says what the program answered to its setup request, so that answer can be waited for. */
  readonly hasSetup: boolean;
  constructor(settle: (action: PipeAction, settled: Settled) => void, hasSetup: boolean) {
    this.settle = settle;
    this.hasSetup = hasSetup;
  }
  track(action: PipeAction): boolean {
    const { kind, payload } = action;
    // An adapter whose session answers `initialize` like any other request of a front never gives that word.
    if (kind === SETUP && this.hasSetup) {
      this.waiting.set(`${SETUP_FACT}:${action.id}`, [action]);
      return true;
    }
    const named = ENDS.get(kind);
    if (named === undefined || !isJsonObjectValue(payload)) {
      return false;
    }
    const id = payload[named];
    if (typeof id !== "string") {
      return false;
    }
    const key = `${named}:${id}`;
    this.waiting.set(key, [...(this.waiting.get(key) ?? []), action]);
    return true;
  }
  /** The turn ended. One that ended otherwise says nothing of the interrupt. */
  turnEnded(turn: string, status: string): void {
    for (const action of this.#take(`turn:${turn}`)) {
      if (status === "interrupted") {
        this.settle(action, { outcome: "applied" });
      }
    }
  }
  taskEnded(task: string, status: string): void {
    if (status === "lost") {
      // It is not known how it ended, and the program may still answer the stop.
      return;
    }
    for (const action of this.#take(`task:${task}`)) {
      if (status === "stopped") {
        this.settle(action, { outcome: "applied" });
      } else {
        this.settle(action, { outcome: "refused", detail: `the task ended by itself: ${status}` });
      }
    }
  }
  /** The program said no to one stop. Another of the same task still waits. */
  stopRefused({ payload }: AdapterFact): void {
    const { task, action: id, detail } = payload;
    const key = `task:${String(task)}`;
    const asked = this.#take(key);
    this.waiting.set(
      key,
      asked.filter((action) => action.id !== id),
    );
    for (const action of asked.filter((one) => one.id === id)) {
      this.settle(action, { outcome: "refused", detail: String(detail) });
    }
  }
  /** Whether a setup request still waits for the program's answer. */
  get awaitsSetup(): boolean {
    return [...this.waiting.keys()].some((key) => key.startsWith(`${SETUP_FACT}:`));
  }
  /** The program's word on a setup request: its yes, or its no in its own words. */
  setupAnswered({ payload }: AdapterFact): void {
    const { action: id, status, detail } = payload;
    for (const action of this.#take(`${SETUP_FACT}:${String(id)}`)) {
      if (status === "ready") {
        this.settle(action, { outcome: "applied" });
      } else {
        this.settle(action, { outcome: "refused", detail: String(detail) });
      }
    }
  }
  #take(key: string): PipeAction[] {
    const actions = this.waiting.get(key) ?? [];
    this.waiting.delete(key);
    return actions;
  }
}

export { DriverControls, SETUP_FACT };
